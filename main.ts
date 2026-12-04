// BTC Ledger bot: 24-bar momentum regime trader for ETH / SOL / RAY quoted in BTC.
//
// Idea, in one line: get invested early when an asset's BTC-ratio is in a clear
// 6-hour uptrend, ride it with a wide trailing stop, and step aside (back to BTC)
// as soon as the 6-hour trend turns down. The dev window (Dec 1-4 2026) showed why
// each half matters: all three ratios rose 7-10% while BTC fell 11% in USD, so
// holding the trend paid; but the ratios move slowly (~3 bp per 15-min bar) under
// loud noise (~35 bp sd), so tight stops and frequent re-entries only bleed the
// 0.3% fee. The thresholds below are wide on purpose: enter at +3% over 24 bars,
// exit at -0.8% over 24 bars, 5% trailing stop, 4% stop-loss from entry, one
// buy of 25% of holdings per position and no pyramiding.
//
// What the bot tracks, and why it must: the replay never tells the bot its BTC
// balance or its positions. Every decision is a percent of total holdings E, so
// the bot keeps its own ledger in exact integer pBTC math, mirroring the house
// rules: a buy spends floor(E * pct / 100) and fills at the asset's next open
// with a 0.3% fee; a sell is valued at the latest close and also fills at the
// next open. An order decided on a line fills only when that asset's next line
// closes exactly one step later; otherwise it was rejected and is forgotten.
// The ledger is what keeps sizing honest: a buy the replay would reject for
// insufficient BTC is never counted as held, and a position is never sold twice.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, exactly
// one JSON decision per line on stdout, then stdin closes and the bot exits.
// Prices are decimal integer strings in pBTC per whole unit; volume is always
// "0". No randomness anywhere: two runs on the same candles answer identically.
//
// Entry point: node main.ts (Node 22 runs this TypeScript as it is, no imports).

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9_970n;
const FEE_DEN = 10_000n;
const UNIT = 1_000_000_000_000n;

// Strategy parameters, chosen on the dev window and checked against its mirror
// (every ratio reflected, i.e. alts falling ~9% against BTC) so the bot does not
// only work when the trend points up. One buy per position, no pyramiding:
// backtests showed adding to winners hurt on both windows (later entries,
// extra 0.3% fees, deeper drawdowns). Dev: score 1.0179, final 1.0326 BTC,
// worst drawdown 1.4%, 6 trades. Mirror: score 0.9899, final 0.9952 BTC,
// worst drawdown 0.5%, 2 trades. The baseline candle-momentum bot scores
// 0.6209 on the same dev window (440 trades, 21.2% drawdown).
const LOOKBACK = 24; // bars for the momentum window (6 hours)
const ENTER = 0.03; // enter when the 24-bar ratio return tops +3%
const EXIT = -0.008; // exit when it drops below -0.8%
const BUY_PCT = 25; // the one buy spends 25% of total holdings
const TRAIL = 0.05; // sell when the close falls 5% under the peak since entry
const STOP = 0.04; // sell when the close falls 4% under the entry fill price
const COOLDOWN = 8; // bars to wait after a buy before buying the same asset again

const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  spend: bigint; // buy: pBTC to spend; sell: quantity (1e-12 units) to sell
  t: number;
}

interface AssetState {
  closes: number[]; // ratio closes as floats, only for momentum ratios
  qtySeen: bigint; // position size the strategy last saw (detects fills)
  entry: number; // fill price of the current position (pBTC per unit)
  peak: number; // highest close since entry
  cool: number; // bars left of the post-buy cooldown
}

/** The bot's own ledger: balance, positions, latest closes, pending orders. */
class Ledger {
  balance: bigint = START_PBTC;
  pos = new Map<string, bigint>();
  latestClose = new Map<string, bigint>();
  pending = new Map<string, Pending>();

  /** Settle the pending order of `asset` against this line's open, if it fills. */
  settle(asset: string, t: number, open: bigint): void {
    const p = this.pending.get(asset);
    if (p === undefined) return;
    this.pending.delete(asset);
    if (t !== p.t + STEP_MS) return; // no candle at the next step: rejected
    if (p.side === 'buy') {
      const qty = ((p.spend * FEE_NUM) / FEE_DEN) * UNIT / open;
      if (qty <= 0n) return; // zero-quantity fill: rejected, keeps its BTC
      this.balance -= p.spend;
      this.pos.set(asset, (this.pos.get(asset) ?? 0n) + qty);
    } else {
      const proceeds = ((p.spend * open) / UNIT) * FEE_NUM / FEE_DEN;
      this.balance += proceeds;
      this.pos.set(asset, (this.pos.get(asset) ?? 0n) - p.spend);
    }
  }

  /** Total holdings E: BTC balance plus every position at its latest close. */
  total(): bigint {
    let e = this.balance;
    for (const [asset, qty] of this.pos) {
      if (qty === 0n) continue;
      const close = this.latestClose.get(asset);
      if (close !== undefined) e += (qty * close) / UNIT;
    }
    return e;
  }

  /** Record a buy of `pct`% of E, if the replay would accept it. */
  buy(asset: string, pct: number, t: number): boolean {
    const spend = (this.total() * BigInt(pct)) / 100n;
    let reserved = 0n;
    for (const p of this.pending.values()) if (p.side === 'buy') reserved += p.spend;
    if (spend > this.balance - reserved) return false;
    this.pending.set(asset, { side: 'buy', spend, t });
    return true;
  }

  /** Record a sell of `pct`% of E (capped at the whole position), if possible. */
  sell(asset: string, pct: number, t: number): boolean {
    const have = this.pos.get(asset) ?? 0n;
    if (have <= 0n) return false;
    const close = this.latestClose.get(asset);
    if (close === undefined) return false;
    const wanted = ((this.total() * BigInt(pct)) / 100n) * UNIT / close;
    const qty = wanted < have ? wanted : have;
    if (qty <= 0n) return false;
    this.pending.set(asset, { side: 'sell', spend: qty, t });
    return true;
  }
}

const ledger = new Ledger();
const states = new Map<string, AssetState>();

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], qtySeen: 0n, entry: 0, peak: 0, cool: 0 };
    states.set(asset, s);
  }
  return s;
}

/** One decision for one candle line. Anything unreadable is answered hold. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;

  // The order decided on this asset's previous line filled at this candle's
  // open (or was rejected when this line is not the very next step).
  ledger.settle(asset, t as number, o);
  ledger.latestClose.set(asset, k);

  const s = stateFor(asset);
  const qty = ledger.pos.get(asset) ?? 0n;
  if (qty !== s.qtySeen) {
    // A fill landed: a bigger position means a buy filled at this open.
    if (qty > s.qtySeen) {
      s.entry = Number(o);
      s.peak = Number(o);
    }
    s.qtySeen = qty;
  }
  s.closes.push(Number(k));
  if (s.cool > 0) s.cool -= 1;

  const n = s.closes.length;
  if (n <= LOOKBACK) return HOLD;
  const mom = s.closes[n - 1] / s.closes[n - 1 - LOOKBACK] - 1;

  if (qty > 0n) {
    const closeNum = Number(k);
    if (closeNum > s.peak) s.peak = closeNum;
    // Exit first, in order of urgency: trend turned, stop-loss, trailing stop.
    // A sell the ledger would refuse (no position left) is answered hold, so
    // the bot never sends an order the replay must reject.
    if (mom < EXIT || closeNum < s.entry * (1 - STOP) || closeNum < s.peak * (1 - TRAIL)) {
      if (ledger.sell(asset, 100, t as number)) return { action: 'sell', pct: 100 };
      return HOLD;
    }
    // No pyramiding: one buy per position. Backtests on the dev window and its
    // mirror both showed adding to winners only adds fees and drawdown.
    return HOLD;
  }

  // Flat: enter only on a clear 6-hour uptrend, then wait out the cooldown.
  // A buy the ledger would refuse (not enough free BTC) is answered hold.
  if (mom > ENTER && s.cool === 0) {
    s.cool = COOLDOWN;
    if (ledger.buy(asset, BUY_PCT, t as number)) return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
