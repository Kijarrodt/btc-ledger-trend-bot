# STRATEGY.md — BTC Ledger trend bot

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. Every trade pays a 0.3% fee and fills at the next
candle's open, at least 20% of total holdings per trade. The score is the final
BTC times one minus the worst drawdown, so a gain that comes with a deep dip
scores worse than a smaller, steadier gain. The final window (Dec 11–14 2026)
is recorded after entries close, so nothing about its direction is known in
advance: the strategy has to work whether alt/BTC ratios rise or fall.

## What the data said

On the dev window (Dec 1–4 2026) BTC fell 11% in USD while ETH, SOL and RAY
rose 7–10% against BTC — a strong, slow drift (~3 bp per 15-minute bar) under
loud noise (~35 bp standard deviation per bar). Two lessons followed:

1. **Holding the trend pays; chopping does not.** The house candle-momentum
   baseline (buy every up candle, sell every down candle) makes 440 trades
   and scores 0.6209 with a 21.2% drawdown — the fee and the whipsaw eat it.
2. **Pyramiding hurts.** Adding to winners was tested both on the dev window
   and on its mirror (every ratio reflected, i.e. alts falling ~9% vs BTC):
   it lowered the score on both, through later entries, extra fees and deeper
   drawdowns. So the bot takes exactly one position per trend, then waits.

## The rules

Per asset, independently, on each candle close:

- **Enter** when the 24-bar (6-hour) return of the asset's BTC-ratio tops
  **+3%**: buy **25%** of total holdings. The high threshold keeps the bot
  out on noise; in the dev window it still entered all three assets.
- **Exit (sell 100%)** when any of these fires:
  - the 24-bar return drops below **−0.8%** (the trend turned);
  - the close falls **4%** under the entry fill price (stop-loss);
  - the close falls **5%** under the highest close since entry (trailing stop).
- **Otherwise hold.** No pyramiding, no re-entry until the trend signal
  fires again, and an 8-bar cooldown after each buy.

## The ledger

The replay never reports the BTC balance or the positions, and every decision
is a percent of total holdings, so the bot keeps its own ledger in exact
integer pBTC math: balance, positions, latest closes and pending orders. A buy
spends floor(E × pct / 100) and fills at the asset's next open with the 0.3%
fee; a sell is valued at the latest close and fills the same way. An order
fills only when the asset's next line closes exactly one step later,
otherwise it was rejected and is forgotten. A buy or sell the ledger would
refuse (not enough free BTC, nothing left to sell) is answered `hold`, so the
bot never sends an order the replay must reject — the dev grade shows 0 of
864 decisions rejected.

## Measured results (kit's `grade-local`, dev window)

| | score | final BTC | worst drawdown | trades |
|---|---|---|---|---|
| This bot | 1.0179 | 1.0326 | 1.42% | 6 |
| Mirror window (ratios reflected) | 0.9899 | 0.9952 | 0.5% | 2 |
| Baseline candle-momentum | 0.6209 | 0.7880 | 21.2% | 440 |
| Hold (no trades) | 1.0000 | 1.0000 | 0% | 0 |

The bot is fully deterministic: no randomness, no clock, no network, no
floating-point money math (floats are used only for momentum ratios). Two
runs on the same candles answer identically, verified by the kit's L1 regrade
(reproduced byte for byte).
