// BTC Ledger bot: selective trend-following on ETH / SOL / RAY quoted in BTC.
//
// Strategy (see STRATEGY.md for the full write-up):
//   - Per asset, EMA(12) vs EMA(24) on the log close (15-minute candles).
//     Enter (buy 30% of total holdings) only when the fast EMA is above the
//     slow one by more than 0.15% and 1-hour momentum is positive, and only
//     while the portfolio drawdown guard is off. Entries are deliberately
//     selective: a 0.3% fee per trade and a 20% minimum size punish
//     overtrading, and most 15-minute wiggles are noise.
//   - Exit the whole position (sell 100%) when the fast EMA crosses back
//     below the slow one, or when the close falls 5% below the peak since
//     entry (trailing stop), or when the portfolio drawdown guard fires.
//   - Drawdown guard: the bot tracks its own estimated equity (BTC balance +
//     positions at latest closes, fills modelled at next opens exactly as the
//     engine does). If estimated equity falls 2% below its peak, it sells
//     everything and blocks new buys until equity recovers to within 0.5%
//     of the peak. The score is final BTC times (1 - worst drawdown), so
//     cutting a drawdown early is worth as much as catching a move.
//   - No pyramiding, no re-entry into a trend that just stopped the bot out
//     (12-step cool-off), no new positions in the last 12 steps: a buy that
//     late has no time to earn back its two 0.3% fees.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in per asset per
// 15-minute step on stdin, exactly one decision line out per line:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// N a whole number 20..100. Prices are decimal integer strings in pBTC per
// whole unit. No network, no randomness, no state beyond the candles seen:
// two runs on the same candles answer identically.
//
// Laid out like the kit baselines: `node main.ts` (erasable TypeScript,
// node 22 runs it as it is). Lines are split on "\n" alone; every line read
// is answered, an empty one or one it cannot read with a hold.

// ---- parameters (chosen by backtesting on the kit's practice window and
// a price-inverted copy of it; see STRATEGY.md) ----
const FAST = 12; // fast EMA length, in 15-min closes (3h)
const SLOW = 24; // slow EMA length (6h)
const MOM = 4; // momentum lookback, in closes (1h)
const ENTRY_GAP = 0.0015; // fast EMA must exceed slow by this many log points at entry (~0.15%)
const TRAIL = 0.05; // trailing stop, log points (~5%)
const GUARD_DD = 0.02; // equity drawdown that fires the guard (2%)
const GUARD_CLEAR = 0.005; // equity must recover to within 0.5% of peak to re-arm
const BUY_PCT = 30; // buy size, % of total holdings
const REARM_AFTER_STOP = 12; // steps after a stop-out before re-entry is allowed
const WARMUP = SLOW; // closes before signals are trusted
const LATE_STEP = 276; // stop opening new positions after this step (of 288)
const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // after a 0.3% fee
const FEE_DEN = 10000n;
const HOLD = '{"action":"hold"}\n';

interface AssetState {
  closes: number[]; // log closes, oldest first
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // estimated units held, in 1e-12 units
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  entryPeak: number; // highest log close since entry
  armed: boolean; // allowed to enter (true after a down-trend / exit)
  lastClose: bigint; // latest close price, pBTC per unit
  stopExitStep: number; // step of the last trailing-stop exit (-1: none)
}

const assets = new Map<string, AssetState>();
function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, qty: 0n, pending: null, entryPeak: -Infinity, armed: true, lastClose: 0n, stopExitStep: -1 };
    assets.set(asset, s);
  }
  return s;
}

// ---- the bot's own ledger estimate (mirrors the engine's arithmetic) ----
let btc = PBTC; // estimated BTC balance, pBTC
let equityPeak = PBTC;

function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.lastClose > 0n) e += (s.qty * s.lastClose) / PBTC;
  }
  return e;
}

/** Apply the fill of a pending order at this candle's open (the engine fills every order at its asset's next open). */
function applyPending(s: AssetState, open: bigint, t: number): void {
  const p = s.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = ((p.amount * FEE_NUM) / FEE_DEN) * PBTC / open;
      if (q > 0n) {
        const firstBuy = s.qty === 0n;
        btc -= p.amount;
        s.qty += q;
        if (firstBuy) s.entryPeak = Math.log(Number(open) / 1e12); // entry marked at the fill price
      }
    } else {
      const gross = (p.amount * open) / PBTC;
      const proceeds = (gross * FEE_NUM) / FEE_DEN;
      btc += proceeds;
      s.qty -= p.amount;
      if (s.qty === 0n) s.entryPeak = -Infinity;
    }
  }
  // t > pending.t + STEP_MS: no candle at the next step, the order was rejected; either way it is gone now.
  s.pending = null;
}

let t0: number | null = null;
let step = 0;
let guardOn = false;

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' || !Number.isSafeInteger(t) ||
    typeof open !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;

  if (t0 === null) t0 = t as number;
  step = Math.round(((t as number) - t0) / STEP_MS);

  const s = stateOf(asset as string);
  s.lastClose = k;
  applyPending(s, o, t as number);

  // Update trend state on the log close.
  const lc = Math.log(Number(k) / 1e12);
  s.closes.push(lc);
  if (s.closes.length > SLOW + MOM + 4) s.closes.shift();
  const aF = 2 / (FAST + 1);
  const aS = 2 / (SLOW + 1);
  s.emaFast = s.emaFast === null ? lc : lc * aF + s.emaFast * (1 - aF);
  s.emaSlow = s.emaSlow === null ? lc : lc * aS + s.emaSlow * (1 - aS);
  if (s.qty > 0n && lc > s.entryPeak) s.entryPeak = lc;

  // Equity + drawdown guard (estimated, from the bot's own ledger).
  const e = equity();
  if (e > equityPeak) equityPeak = e;
  const dd = Number(equityPeak - e) / Number(equityPeak);
  if (dd >= GUARD_DD) guardOn = true;
  else if (guardOn && dd <= GUARD_CLEAR) guardOn = false;

  const holding = s.qty > 0n || (s.pending !== null && s.pending.side === 'buy');
  const warm = s.closes.length >= WARMUP && s.emaFast !== null && s.emaSlow !== null;
  const fast = s.emaFast!;
  const slow = s.emaSlow!;

  // --- exits first: a position is sold whole on trend reversal, trailing stop, or guard ---
  if (s.qty > 0n && s.pending === null) {
    const trendDown = fast < slow;
    const stoppedOut = s.entryPeak !== -Infinity && lc < s.entryPeak - TRAIL;
    if (trendDown || stoppedOut || guardOn) {
      s.pending = { side: 'sell', t: t as number, amount: s.qty };
      s.armed = false;
      if (stoppedOut && !trendDown && !guardOn) s.stopExitStep = step;
      return '{"action":"sell","pct":100}\n';
    }
  }

  // --- entries: armed, trend up by more than the entry gap, positive momentum ---
  // A trailing-stop exit while the trend is still up re-arms after REARM_AFTER_STOP steps.
  if (!s.armed && s.stopExitStep >= 0 && step - s.stopExitStep >= REARM_AFTER_STOP && fast > slow) s.armed = true;
  if (!holding && s.pending === null && warm && !guardOn && step < LATE_STEP) {
    if (s.armed && fast > slow && fast - slow > ENTRY_GAP) {
      const mom = s.closes[s.closes.length - 1]! - s.closes[s.closes.length - 1 - MOM]!;
      if (mom > 0) {
        const spend = (e * BigInt(BUY_PCT)) / 100n;
        // Only buy what the BTC balance can cover (pending buys already committed are excluded from btc).
        if (spend > 0n && spend <= btc) {
          s.pending = { side: 'buy', t: t as number, amount: spend };
          s.armed = false;
          return `{"action":"buy","pct":${BUY_PCT}}\n`;
        }
      }
    }
    // Re-arm once the trend is down again, so the next up-move is a fresh signal.
    if (fast <= slow) s.armed = true;
  }

  return HOLD;
}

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
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
