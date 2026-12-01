// BTC race 24h bot: event-time CUSUM continuation (Sol design).
//
// Detect repeated upward price changes in event time (a new event only when
// the minute close differs from the preceding valid minute close), enter
// during an active move, and hold for a move large enough to cover the
// ~26 bps full-size round-trip cost. Long only, one open position, at most
// one order per batch. All arithmetic is BigInt; prices, micro-USDC, token
// quantities and indicator accumulators are integers. No randomness, no wall
// clock: elapsed time comes from harness bar timestamps only.
//
// Configs (test only A/B/C; this file ships one):
//   A default:     entry U 12 bps, min 12-event range 60 bps, TP 80, SL 45, hold 45 min
//   B more active: entry U  8 bps, min 12-event range 50 bps, TP 70, SL 40, hold 35 min
//   C larger moves: entry U 18 bps, min 12-event range 80 bps, TP 100, SL 55, hold 60 min

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

interface BotConfig {
  entryUBps: bigint;
  minRangeBps: bigint;
  takeProfitBps: bigint;
  stopLossBps: bigint;
  maxHoldMin: bigint;
}

const CONFIGS: Record<string, BotConfig> = {
  A: { entryUBps: 12n, minRangeBps: 60n, takeProfitBps: 80n, stopLossBps: 45n, maxHoldMin: 45n },
  B: { entryUBps: 8n, minRangeBps: 50n, takeProfitBps: 70n, stopLossBps: 40n, maxHoldMin: 35n },
  C: { entryUBps: 18n, minRangeBps: 80n, takeProfitBps: 100n, stopLossBps: 55n, maxHoldMin: 60n },
};

// Selected configuration (change only to A, B or C when grading).
const CONFIG_NAME = 'C';
const CFG: BotConfig = CONFIGS[CONFIG_NAME]!;

// --- constants (all in the units the SPEC fixes) ---------------------------
const PPM_PER_BP = 100n; // 1 bp = 100 ppm
const PPM_SCALE = 1_000_000n; // r_j is in parts per million
const CUSUM_DECAY_PPM = 100n; // 1 bp deducted per event, incl. downward ones
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in micro-USDC
const BUY_SLIPPAGE_BPS = 35;
const EXIT_SLIPPAGE_BPS = 100;
const HARD_EXIT_SLIPPAGE_BPS = 10_000;
const TRAILING_ARM_BPS = 60n;
const TRAILING_GIVEBACK_BPS = 25n;
const STALE_LIMIT = 15; // consecutive unchanged closes while holding
const EVENT_WINDOW = 12; // events in the range / age checks
const POSITIVE_WINDOW = 4; // latest events for the positive-count check
const POSITIVE_MIN = 3; // of the latest 4 event changes must be positive
const MAX_EVENT_AGE_12_MS = 120 * 60_000;
const MAX_EVENT_AGE_4_MS = 30 * 60_000;
const EXIT_COOLDOWN_MS = 3 * 60_000;
const MINUTE_MS = 60_000;
const BUY_EQUITY_PCT = 65n; // buy the smaller of 65% of equity ...
const BUY_CASH_PCT = 99n; // ... and 99% of available cash
const DD_HALT_ENTRIES_PCT = 10n; // 10% drawdown: no new entries, rest of replay
const DD_LIQUIDATE_PCT = 12n; // 12% drawdown: sell everything, stay halted

interface PriceEvent {
  price: bigint;
  t: number;
  r: bigint; // signed change vs the previous event close, in ppm
}

// --- mutable state (deterministic: derived only from hello + batches) ------
let events: PriceEvent[] = [];
let cusumU = 0n;
let prevClose: bigint | null = null;
let lastBarT: number | null = null;
let pending: { clientId: string; side: 'buy' | 'sell' } | null = null;
let orderSeq = 0;
let entryNum = 0n; // sum(fill price * fill qty): weighted entry price numerator
let entryDen = 0n; // sum(fill qty): weighted entry price denominator
let entryFillT = -1; // ms of the first entry fill (open of its fill bar), -1 when flat
let highPrice = 0n; // highest closed-bar price since the first entry fill
let trailingArmed = false;
let lastExitT: number | null = null;
let eventsSinceBlock = 0; // new price-change events since the latest exit / buy rejection / reset
let staleCount = 0; // consecutive unchanged closes while holding
let highWater = 0n; // peak marked equity, micro-USDC
let haltEntries = false;
let haltAll = false;

function nextClientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function resetEventState(): void {
  events = [];
  cusumU = 0n;
  eventsSinceBlock = 0;
  staleCount = 0;
}

function clearEntryState(): void {
  entryNum = 0n;
  entryDen = 0n;
  entryFillT = -1;
  highPrice = 0n;
  trailingArmed = false;
  staleCount = 0;
}

await runBars({
  onHello(state: BarsState): void {
    highWater = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    // 1. Reconcile reported fills first, in supplied order.
    for (const fill of batch.fills) {
      if (pending === null || fill.client_id !== pending.clientId) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        const price = BigInt(fill.price);
        const qty = BigInt(fill.qty);
        if (entryDen === 0n) {
          // Revision 2: fill_bar is the close time of the bar at whose OPEN
          // the fill happened, so the fill itself occurred one minute
          // earlier; anchor hold-time elapsed on the actual fill time.
          entryFillT = fill.fill_bar - MINUTE_MS;
          highPrice = price;
        } else if (price > highPrice) {
          highPrice = price;
        }
        entryNum += price * qty;
        entryDen += qty;
        trailingArmed = false;
        pending = null;
      } else if (fill.side === 'buy' && fill.status === 'rejected') {
        // A rejected buy is terminal: need 2 subsequent events before retrying.
        pending = null;
        eventsSinceBlock = 0;
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        lastExitT = batch.t;
        cusumU = 0n;
        eventsSinceBlock = 0;
        clearEntryState();
        pending = null;
      } else if (fill.side === 'sell' && fill.status === 'rejected') {
        // A rejected exit is retried on the next batch while a position remains.
        pending = null;
      }
    }

    // 2. Equity / high-water mark / drawdown risk controls (every batch).
    const equity = state.equity;
    if (equity > highWater) highWater = equity;
    if (highWater > 0n) {
      const ddNum = highWater - equity; // >= 0 once highWater is the peak
      if (ddNum * 100n >= highWater * DD_LIQUIDATE_PCT) {
        haltEntries = true;
        haltAll = true;
      } else if (ddNum * 100n >= highWater * DD_HALT_ENTRIES_PCT) {
        haltEntries = true;
      }
    }

    // 3. The closed bar for our symbol (absent when the recorder took no sample).
    let bar: { t: number; c: string } | null = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) {
        bar = b;
        break;
      }
    }
    if (bar === null) return [];

    const barT: number = bar.t;
    const closeRaw = BigInt(bar.c);

    // Duplicate / older bars: ignore for indicators (fills already reconciled).
    if (lastBarT !== null && barT <= lastBarT) return [];

    // Missing minute (timestamp jump > 1 min) or nonpositive/malformed close:
    // reset event history and U, suppress new entries, liquidate if holding.
    let dataGap = false;
    if ((lastBarT !== null && barT - lastBarT > MINUTE_MS) || closeRaw <= 0n) {
      dataGap = true;
      resetEventState();
      prevClose = null;
      lastBarT = barT;
      if (closeRaw <= 0n) {
        // No usable close this minute: exit evaluation needs a price, so if we
        // hold we cannot price a sell now; the next valid bar retries it.
        return [];
      }
    }

    const close: bigint = closeRaw;
    const heldBefore = state.positions.get(SYMBOL);
    const heldQty: bigint = heldBefore === undefined ? 0n : BigInt(heldBefore.qty);

    // 4. Minute history + event history. Flat minutes never advance indicators.
    let newPositiveEvent = false;
    if (prevClose !== null && close !== prevClose) {
      // Signed change in ppm vs the preceding valid minute close, truncated
      // toward zero (BigInt division truncates toward zero). The preceding
      // minute close equals the latest event close whenever events exist.
      const r = (PPM_SCALE * (close - prevClose)) / prevClose;
      cusumU += r - CUSUM_DECAY_PPM;
      if (cusumU < 0n) cusumU = 0n;
      events.push({ price: close, t: barT, r });
      eventsSinceBlock += 1;
      if (r > 0n) newPositiveEvent = true;
      staleCount = 0;
    } else if (prevClose !== null && close === prevClose) {
      if (heldQty > 0n) staleCount += 1;
    }
    prevClose = close;
    lastBarT = barT;

    if (state.warmingUp) return [];

    // 5. Exits (evaluated on every valid minute, flat minutes included).
    if (heldQty > 0n && entryDen > 0n) {
      if (close > highPrice) highPrice = close;
      // Trailing-stop arm: once a close reaches +60 bps above the entry price.
      if (!trailingArmed && close * 10_000n * entryDen >= entryNum * (10_000n + TRAILING_ARM_BPS)) {
        trailingArmed = true;
      }

      let exitSlippage: number | null = null;
      if (haltAll) {
        exitSlippage = HARD_EXIT_SLIPPAGE_BPS; // equity guard (highest priority)
      } else if (dataGap) {
        exitSlippage = HARD_EXIT_SLIPPAGE_BPS; // data-integrity exit
      } else if (close * 10_000n * entryDen <= entryNum * (10_000n - CFG.stopLossBps)) {
        exitSlippage = HARD_EXIT_SLIPPAGE_BPS; // stop-loss
      } else if (trailingArmed && close * 10_000n <= highPrice * (10_000n - TRAILING_GIVEBACK_BPS)) {
        exitSlippage = EXIT_SLIPPAGE_BPS; // trailing stop
      } else if (close * 10_000n * entryDen >= entryNum * (10_000n + CFG.takeProfitBps)) {
        exitSlippage = EXIT_SLIPPAGE_BPS; // take-profit
      } else if (entryFillT >= 0 && barT - entryFillT >= Number(CFG.maxHoldMin) * MINUTE_MS) {
        exitSlippage = EXIT_SLIPPAGE_BPS; // time exit
      } else if (staleCount >= STALE_LIMIT) {
        exitSlippage = EXIT_SLIPPAGE_BPS; // stale-price exit
      }

      if (exitSlippage !== null && pending === null) {
        const clientId = nextClientId();
        pending = { clientId, side: 'sell' };
        return [{ side: 'sell', client_id: clientId, symbol: SYMBOL, qty: heldQty.toString(), max_slippage_bps: exitSlippage }];
      }
      return [];
    }

    // 6. Entries: flat, no pending order, every gate holds.
    if (heldQty > 0n || pending !== null) return [];
    if (haltEntries || haltAll) return [];
    if (!newPositiveEvent) return [];
    if (events.length < EVENT_WINDOW) return [];
    if (eventsSinceBlock < 2) return [];
    if (lastExitT !== null && barT - lastExitT < EXIT_COOLDOWN_MS) return [];

    const latest4 = events.slice(events.length - POSITIVE_WINDOW);
    let positiveCount = 0;
    for (const e of latest4) if (e.r > 0n) positiveCount += 1;
    if (positiveCount < POSITIVE_MIN) return [];

    if (cusumU < CFG.entryUBps * PPM_PER_BP) return [];

    const latest12 = events.slice(events.length - EVENT_WINDOW);
    let rangeHigh = latest12[0]!.price;
    let rangeLow = latest12[0]!.price;
    for (const e of latest12) {
      if (e.price > rangeHigh) rangeHigh = e.price;
      if (e.price < rangeLow) rangeLow = e.price;
    }
    if ((rangeHigh - rangeLow) * 10_000n < rangeLow * CFG.minRangeBps) return [];
    if (barT - latest12[0]!.t > MAX_EVENT_AGE_12_MS) return [];
    if (barT - latest4[0]!.t > MAX_EVENT_AGE_4_MS) return [];

    // Size: smaller of 65% of marked equity and 99% of available cash.
    const byEquity = (BUY_EQUITY_PCT * equity) / 100n;
    const byCash = (BUY_CASH_PCT * state.cash) / 100n;
    const notional = byEquity < byCash ? byEquity : byCash;
    if (notional < MIN_NOTIONAL) return [];

    const clientId = nextClientId();
    pending = { clientId, side: 'buy' };
    cusumU = 0n;
    return [{ side: 'buy', client_id: clientId, symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS }];
  },
});
