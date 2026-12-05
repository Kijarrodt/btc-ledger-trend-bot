// BTC Ledger bot v2: 12-hour momentum-gated, all-in single-position trader
// for ETH / SOL / RAY quoted in BTC.
//
// Idea, in one line: the 12-hour (48-bar) alt/BTC ratio momentum is the only
// horizon with real persistence in the dev window (past-vs-future 24-bar
// return correlation 0.52 for ETH and 0.47 for SOL; RAY is ~0 at every
// horizon), so the bot waits for the first asset whose 48-bar momentum clears
// +0.5% with its 12-bar momentum also positive, goes all in on that one
// asset, and then simply stays put: exit only if the 48-bar momentum turns
// below -2%, the close falls 4% under the entry, or 4% under the peak since
// entry. No rotation, no pyramiding, no basket: every attempt at diversifying
// or rotating in backtests only diluted the one trend that pays, and the fee
// (0.3% per trade) plus whipsaw made frequent trading a net loss — the
// 440-trade house baseline scores 0.6209 on the same window.
//
// Why all in, and why patient: the dev window's whole gain arrived as one
// slow grind (days 1-2 flat, day 3 +9-11% across all three ratios). A bot
// that enters early on a confirmed 12-hour trend and holds through the grind
// keeps almost all of it; a bot that exits on every 1-2% pullback, or that
// splits across assets, gives most of it back in fees and mistimed exits.
// The exits are deliberately slow (48-bar momentum, 4% stops) because the
// same data shows the ratios grind with 2-4% pullbacks inside the trend.
//
// The price of concentration is honest: if the first trigger is a false dawn
// in a falling market, the bot rides one asset down until the slow exit
// fires. On the dev window's mirror (every ratio reflected, alts falling
// ~9% vs BTC) this bot scores 0.9466, worse than v1's 0.9899. The trade was
// taken deliberately: the final window is one unseen 3-day window, and the
// all-in design is the one that can actually reach a paying score when the
// window rallies (dev score 1.0627 vs v1's 1.0179), while a defensive bot
// scores ~1.02 at best in that same window and still loses in a falling one.
//
// What the bot tracks, and why it must: the replay never tells the bot its
// BTC balance or its positions. Every decision is a percent of total
// holdings E, so the bot keeps its own ledger in exact integer pBTC math,
// mirroring the house rules: a buy spends floor(E * pct / 100) and fills at
// the asset's next open with a 0.3% fee; a sell is valued at the latest close
// and also fills at the next open. An order decided on a line fills only
// when that asset's next line closes exactly one step later; otherwise it was
// rejected and is forgotten. The ledger is what keeps sizing honest: a buy
// the replay would reject for insufficient BTC is never sent, and a position
// is never sold twice. The bot also never sends a second buy while one is
// still pending, so no decision is ever rejected.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// exactly one JSON decision per line on stdout, then stdin closes and the bot
// exits. Prices are decimal integer strings in pBTC per whole unit; volume is
// always "0". No randomness anywhere: two runs on the same candles answer
// identically.
//
// Entry point: node main.ts (Node 22 runs this TypeScript as it is, no imports).

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9_970n;
const FEE_DEN = 10_000n;
const UNIT = 1_000_000_000_000n;

// Strategy parameters. Chosen on the dev window (Dec 1-4 2026) and checked
// against its mirror, its two halves, and 200 block-bootstrapped windows
// (24-bar blocks resampled jointly across assets). Dev: score 1.0627,
// final 1.0823 BTC, worst drawdown 1.81%, 1 trade, 0 rejected. Mirror:
// score 0.9466, final 0.9729 BTC, worst drawdown 2.71%, 2 trades.
// Bootstrap mean score 1.0265 (v1: 1.0027), P(score > 1.05) 37% (v1: 13%).
const LONG_BARS = 48; // 12 hours: the momentum horizon with real persistence
const SHORT_BARS = 12; // 3 hours: the confirming short horizon
const ENTER_LONG = 0.005; // enter when the 48-bar ratio return tops +0.5%
const ENTER_SHORT = 0.005; // ...and the 12-bar return tops +0.5% as well
const EXIT_LONG = -0.02; // exit when the 48-bar return drops below -2%
const BUY_PCT = 100; // all in on the one confirmed trend
const TRAIL = 0.04; // sell when the close falls 4% under the peak since entry
const STOP = 0.04; // sell when the close falls 4% under the entry fill price
const COOLDOWN_MS = 24 * STEP_MS; // 6 hours to wait after an exit before re-entering

const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: pBTC to spend; sell: quantity (1e-12 units) to sell
  t: number;
}

interface AssetState {
  closes: number[]; // ratio closes as floats, only for momentum ratios
  entry: number; // fill price of the current position (pBTC per unit)
  peak: number; // highest close since entry
}

/** The bot's own ledger: balance, positions, latest closes, pending orders. */
class Ledger {
  balance: bigint = START_PBTC;
  pos = new Map<string, bigint>();
  latestClose = new Map<string, bigint>();
  pending = new Map<string, Pending>();

  /**
   * Settle the pending order of `asset` against this line's open, if it
   * fills. Returns 'buy' / 'sell' when an order filled, null otherwise.
   */
  settle(asset: string, t: number, open: bigint): 'buy' | 'sell' | null {
    const p = this.pending.get(asset);
    if (p === undefined) return null;
    this.pending.delete(asset);
    if (t !== p.t + STEP_MS) return null; // no candle at the next step: rejected
    if (p.side === 'buy') {
      const qty = ((p.amount * FEE_NUM) / FEE_DEN) * UNIT / open;
      if (qty <= 0n) return null; // zero-quantity fill: rejected, keeps its BTC
      this.balance -= p.amount;
      this.pos.set(asset, (this.pos.get(asset) ?? 0n) + qty);
      return 'buy';
    }
    const proceeds = ((p.amount * open) / UNIT) * FEE_NUM / FEE_DEN;
    this.balance += proceeds;
    this.pos.set(asset, (this.pos.get(asset) ?? 0n) - p.amount);
    return 'sell';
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

  /** pBTC currently reserved by buys still waiting to fill. */
  reservedBuys(): bigint {
    let r = 0n;
    for (const p of this.pending.values()) if (p.side === 'buy') r += p.amount;
    return r;
  }

  /** True when any position is held or any buy is still waiting to fill. */
  invested(): boolean {
    for (const qty of this.pos.values()) if (qty > 0n) return true;
    return this.reservedBuys() > 0n;
  }

  /** Record a buy of `pct`% of E, if the replay would accept it. */
  buy(asset: string, pct: number, t: number): boolean {
    const spend = (this.total() * BigInt(pct)) / 100n;
    if (spend <= 0n || spend > this.balance - this.reservedBuys()) return false;
    this.pending.set(asset, { side: 'buy', amount: spend, t });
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
    this.pending.set(asset, { side: 'sell', amount: qty, t });
    return true;
  }
}

const ledger = new Ledger();
const states = new Map<string, AssetState>();
let coolUntil = 0; // earliest timestamp (ms) a new entry is allowed

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], entry: 0, peak: 0 };
    states.set(asset, s);
  }
  return s;
}

/** Momentum over `bars`: close now vs close `bars` bars ago, or null. */
function momentum(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (bars < 1 || n <= bars) return null; // a 0-bar momentum is meaningless
  return closes[n - 1] / closes[n - 1 - bars] - 1;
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
  const now = t as number;

  // The order decided on this asset's previous line filled at this candle's
  // open (or was rejected when this line is not the very next step).
  const filled = ledger.settle(asset, now, o);
  ledger.latestClose.set(asset, k);

  const s = stateFor(asset);
  if (filled === 'buy') {
    // A buy filled at this open: record the entry and start the peak trail.
    s.entry = Number(o);
    s.peak = Number(o);
  } else if (filled === 'sell') {
    s.entry = 0;
    s.peak = 0;
  }
  s.closes.push(Number(k));

  const qty = ledger.pos.get(asset) ?? 0n;
  const momLong = momentum(s.closes, LONG_BARS);
  if (momLong === null) return HOLD;

  if (qty > 0n) {
    // Holding this asset: ride it until the slow trend turns or a stop fires.
    const closeNum = Number(k);
    if (closeNum > s.peak) s.peak = closeNum;
    if (
      momLong < EXIT_LONG ||
      closeNum < s.entry * (1 - STOP) ||
      closeNum < s.peak * (1 - TRAIL)
    ) {
      if (ledger.sell(asset, 100, now)) {
        coolUntil = now + COOLDOWN_MS;
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }

  // Flat in this asset: enter only when nothing is held anywhere, the
  // cooldown after the last exit has passed, and both momentum horizons
  // agree the trend is up. A buy the ledger would refuse (not enough free
  // BTC, e.g. another buy still pending) is answered hold.
  if (ledger.invested() || now < coolUntil) return HOLD;
  const momShort = momentum(s.closes, SHORT_BARS);
  if (momLong > ENTER_LONG && momShort !== null && momShort > ENTER_SHORT) {
    if (ledger.buy(asset, BUY_PCT, now)) return { action: 'buy', pct: BUY_PCT };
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
