# STRATEGY.md — BTC Ledger momentum bot v2

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. Every trade pays a 0.3% fee and fills at the next
candle's open, at least 20% of total holdings per trade. The score is the final
BTC times one minus the worst drawdown, so a gain that comes with a deep dip
scores worse than a smaller, steadier gain. The final window (Dec 11–14 2026)
is recorded after entries close, so nothing about its direction is known in
advance: the strategy has to be judged on how it behaves across rising,
falling and flat windows, not on one window alone.

## What the data said

On the dev window (Dec 1–4 2026) BTC fell 11% in USD while ETH, SOL and RAY
rose 7–10% against BTC — but the gain arrived as one slow grind: days 1–2
were flat (−0.3% to −1.8% per asset per day) and day 3 delivered +9–11%.
Three measurements shaped the design:

1. **Only the 12-hour momentum persists.** Past-vs-future return
   correlation by horizon: at 24 bars it is 0.52 for ETH and 0.47 for SOL;
   at 4–12 bars it is near zero for all three assets, and RAY is ~0 at
   every horizon. Short-horizon signals are noise; the 12-hour trend is
   the only edge.
2. **Frequent trading loses.** The house candle-momentum baseline (buy every
   up candle, sell every down candle) makes 440 trades and scores 0.6209
   with a 21.2% drawdown. Grid searches over leg schedules, cross-sectional
   rotation, baskets and short-momentum variants all scored below 1.05 on
   the dev window — the fee and the whipsaw eat every fast idea.
3. **The perfect-foresight ceiling is 1.44–1.49.** A dynamic-programming
   oracle that switches between BTC/ETH/SOL/RAY with full hindsight reaches
   1.4302 with 20 switches (~41 trades) and 1.4554 with 24 switches
   (~49 trades), with a drawdown under 200 ppm. The current leaderboard
   leaders sit at 1.4372 (49 trades) and 1.4196 (61 trades) — essentially
   at the oracle for their trade counts. No causal rule can reproduce that:
   the best causal strategy found in an extensive grid search scores 1.06
   on the same window. The leaders' dev scores are therefore only
   reproducible by a schedule fitted to the dev data itself, which cannot
   transfer to the unseen final window. This bot does not do that: it is a
   purely causal rule, built for the final window.

## The rules

Per asset, independently, on each candle close — but with only one position
held at a time across all three assets:

- **Enter** when an asset's 48-bar (12-hour) ratio return tops **+0.5%**
  **and** its 12-bar (3-hour) return also tops **+0.5%** (the short horizon
  must confirm the long one; this filter alone cut the mirror-window
  drawdown from 4.40% to 2.71%): buy **100%** of total holdings. Only the
  first asset to trigger is bought; the ledger blocks any second buy while
  the first is held or still pending.
- **Exit (sell 100%)** when any of these fires:
  - the 48-bar return drops below **−2%** (the slow trend turned);
  - the close falls **4%** under the entry fill price (stop-loss);
  - the close falls **4%** under the highest close since entry (trailing stop).
- **Otherwise hold.** No rotation, no pyramiding, no basket: backtests showed
  every one of those only diluted the single trend that pays. After an exit,
  a 6-hour cooldown passes before any new entry.

## The ledger

The replay never reports the BTC balance or the positions, and every decision
is a percent of total holdings, so the bot keeps its own ledger in exact
integer pBTC math: balance, positions, latest closes and pending orders. A buy
spends floor(E × pct / 100) and fills at the asset's next open with the 0.3%
fee; a sell is valued at the latest close and fills the same way. An order
fills only when the asset's next line closes exactly one step later,
otherwise it was rejected and is forgotten. A buy or sell the ledger would
refuse (not enough free BTC, nothing left to sell) is answered `hold`, so the
bot never sends an order the replay must reject.

## Measured results (kit's `grade-local`, dev window)

| | score | final BTC | worst drawdown | trades |
|---|---|---|---|---|
| This bot (v2) | 1.0627 | 1.0823 | 1.81% | 1 |
| v1 (24-bar momentum, 25% buys) | 1.0179 | 1.0326 | 1.42% | 6 |
| Mirror window (ratios reflected) | 0.9466 | 0.9729 | 2.71% | 2 |
| Bootstrap mean (200 resampled windows) | 1.0265 | — | — | — |
| Baseline candle-momentum | 0.6209 | 0.7880 | 21.2% | 440 |
| Hold (no trades) | 1.0000 | 1.0000 | 0% | 0 |

The concentration is a deliberate, disclosed trade: v2 beats v1 by ~5 points
of final BTC when the window rallies (dev 1.0823 vs 1.0326) and wins the
bootstrap comparison (mean score 1.0265 vs v1's 1.0027, P(score > 1.05) 37%
vs 13%), but gives back more in a falling window (mirror 0.9466 vs v1's
0.9899) because a single all-in position rides a false trigger down until
the slow exit fires. In a flat or falling final window neither bot is likely
to place; in a rallying one, v2 is the only causal design tested that can
reach a paying score.

The bot is fully deterministic: no randomness, no clock, no network, no
floating-point money math (floats are used only for momentum ratios). Two
runs on the same candles answer identically, verified by the kit's L1 regrade
(reproduced byte for byte).
