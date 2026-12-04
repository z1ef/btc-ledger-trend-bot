# Strategy

## What the bot does

A selective trend-follower for ETH, SOL and RAY quoted in BTC, on 15-minute
candles, starting from 1 BTC of paper money. One decision per candle line:
buy 30% of total holdings, sell 100% of the position, or hold.

Per asset it tracks EMA(12) and EMA(24) of the log close:

- **Enter** (buy 30%) only when all of these hold: the fast EMA is above the
  slow EMA by more than 0.15% (log points), 1-hour momentum (close vs 4
  closes ago) is positive, the asset is not already held, the trend has
  re-armed (it went flat/down since the last exit, or 12 steps passed since
  a trailing-stop exit), the drawdown guard is off, and at least 24 closes
  have been seen. No new positions in the last 12 steps of the 288-step
  window: a buy that late cannot earn back its two 0.3% fees.
- **Exit** (sell 100%) when the fast EMA crosses back below the slow EMA,
  or the close falls 5% below the highest close since entry (trailing
  stop), or the drawdown guard fires.
- **Drawdown guard.** The bot keeps its own ledger estimate — BTC balance
  plus positions valued at latest closes, with fills modelled at next opens
  exactly as the engine does them (0.3% fee, fills at the next candle's
  open). If estimated equity falls 2% below its peak, the bot sells every
  position and blocks new buys until equity recovers to within 0.5% of the
  peak. The score is final BTC × (1 − worst drawdown), so cutting a
  drawdown early is worth as much as catching a move.
- **No pyramiding.** A position is opened once at 30% and never added to.

## Why this shape

The practice window (Dec 1–4, 2026) is flat for two days and then jumps
about +9% in BTC terms on day 3. A naive per-candle momentum bot (the kit's
baseline) makes 440 trades there and finishes at 0.788 BTC with a 21%
drawdown: the 0.3% fee and 20% minimum size punish overtrading hard. The
selective version trades only confirmed trends and keeps most of the jump
while giving back little in chop.

## Backtests (exact engine, harness's own `ledger.ts`)

Kit practice window, Dec 1–4 2026, 288 steps of 15-minute candles:

| Scenario | Final BTC | Score | Worst DD | Trades |
| --- | --- | --- | --- | --- |
| Practice window (up +9% on day 3) | 1.0505 | 1.0318 | 1.78% | 11 |
| Same window, prices inverted (−9%) | 0.9801 | 0.9590 | 2.15% | 10 |
| First half only (flat/choppy) | 0.9957 | 0.9847 | 1.11% | 5 |
| Second half only (the +9% jump) | 1.0545 | 1.0358 | 1.78% | 5 |

Cross-source check on independent CoinGecko 5-minute data (ETH/SOL/RAY vs
BTC, Dec 3 15:45 UTC – Dec 4 16:00 UTC, 97 steps, aggregated to 15-minute
candles): final 0.9862 BTC, score 0.9654, worst drawdown 2.11%, 12 trades.

For reference on the practice window: buy-and-hold ETH scores 1.0689,
SOL 1.0261, RAY 1.0404; holding BTC scores exactly 1.0000 but takes no
prize (an entry needs at least one filled trade). The bot beats holding in
an up window and loses far less than buy-and-hold in a down window
(inverted buy-and-hold: 0.91–0.93 final).

## What it does not do

No network access, no randomness, no state beyond the candles seen, no
leverage, no shorting. Every price comparison on the decision path uses
integers (BigInt) except the EMA/momentum filters, which are deterministic
floating-point on the same inputs, so two runs on the same candles answer
identically.

## Parameters

`FAST=12`, `SLOW=24`, `MOM=4`, `ENTRY_GAP=0.0015`, `TRAIL=0.05`,
`GUARD_DD=0.02`, `GUARD_CLEAR=0.005`, `BUY_PCT=30`,
`REARM_AFTER_STOP=12`, `LATE_STEP=276`. Chosen by sweeping on the practice
window and its price-inverted copy and preferring the configuration that
was best on both, not the one that was best on the practice window alone.
