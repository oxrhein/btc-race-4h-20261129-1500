// BTC scalp race bot: core long + small tactical swings, 1-minute cbBTC bars.
//
// Strategy (fitted on the published 24h dev window, 1440 bars):
//   - The dev window is close to a random walk with a slow upward drift
//     (+104 bps over 24h, 1-min return stdev ~5.7 bps). No directional
//     signal tested (EMA crosses, slow trend filters, momentum sleeves,
//     dip-buying) beat the ~15 bps round-trip cost at $100 size, and every
//     full-size exit/re-entry bled money, so the bot stays invested.
//   - Core: accumulate 90% of equity in $100 chunks (small chunks pay far
//     less price impact than one $1,000 order), hold it through the window.
//   - Swings: one $100 trim at a time. Trim the core when the last
//     10-bar return tops +15 bps while the latest bar stalls (sharp rises
//     pull back ~10 bps over the next 15 bars on dev), and rebuy only once
//     the price has dropped 5+ bps from the trim. A trim is closed after
//     25 bars at the latest, whatever the price. Buying dips was tested
//     too and dropped: on dev it fired in bunches through downtrends and
//     lost ~$0.30 per round trip in both halves of the window, while the
//     trim-only version stayed positive.
//   - Unwind: in the last 40 bars of the window, close any open swing and
//     sell the core back in $100 chunks, so the forced flatten at the end
//     never pays full-size impact. The window length is inferred from
//     hello.first_close_ms against the two public window starts (dev and
//     race); an unrecognised window simply holds to the flatten.
//   - No crash guard: on dev, every drawdown exit fired on noise and cost
//     far more than it saved (buy-and-hold max drawdown was only 2.3%).
//
// Costs: every trade is the $100 minimum, so a round trip costs about
// 15 bps (4 fee + 2 slippage + ~1.6 impact per side at the dev depth).
// Dev-window grade of this exact bot (own replay driver, fill model from
// the rules: fee 4 bps, slippage 2 bps, impact 1 + a/D, 1-bar latency):
// net PnL +$1.51, 55 trades, max drawdown 2.11%, per-bar Sharpe +0.0023,
// and two runs produce byte-identical reply logs. The build/unwind chunks
// are a fixed ~19 trades per window, so a 240-bar race window sees
// 21-29 trades on every 240-bar slice of dev (min 21), above the
// 20-trade guardrail, with max drawdown under 2.1% on every slice.
//
// Determinism: every decision is a pure function of the bars and the
// account the harness sent; no clock, no environment, no randomness.
// The bot speaks agent-fun/bars-replay/v1 directly over NDJSON.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ config
// Public window starts (competition.yaml): dev opens 2026-11-28 15:00 UTC
// (first bar closes 15:01), race starts 2026-11-30 15:15 UTC (first bar
// closes 15:16). The dev window ends 2026-11-29 15:00 UTC.
const DEV_FIRST_CLOSE_MS = 1795878060000n;
const RACE_FIRST_CLOSE_MS = 1796051760000n;
const WINDOW_TOL_MS = 2n * 3600n * 1000n; // recognise a start within 2h
const DEV_BARS = 1440;
const RACE_BARS = 240;
const UNWIND_BARS = 40; // sell the core back over the last 40 bars
const WARMUP_CLOSES = 30; // closes needed before the first trade
const CORE_TARGET_QUOTE = 900_000_000n; // $900 of core (90% of $1,000)
const BUILD_GAP_BARS = 3; // bars between core build buys
const UNWIND_GAP_BARS = 2; // bars between unwind sells
const SELL_LOOKBACK = 10; // trim when the last-10-bar return tops ...
const SELL_THR_TENTHS = 150n; // ... +15.0 bps while the latest bar stalls
const REBUY_DROP_TENTHS = 50n; // rebuy a trim once 5.0+ bps below the trim price
const SWING_MAX_BARS = 25; // close any swing after 25 bars at the latest
const MAX_SLIPPAGE_BPS = 150; // room for gap moves; 1-min moves are ~6 bps

// ------------------------------------------------------------------ types
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

type AwaitingKind = 'build' | 'trim' | 'rebuy' | 'close' | 'unwind';
interface Awaiting { id: string; kind: AwaitingKind; px: bigint; idx: number }
interface Swing { kind: 'trim'; px: bigint; idx: number }

// ------------------------------------------------------------------ helpers
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

// ------------------------------------------------------------------ the bot
async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const symbol = 'CBBTC';
  let priceScale = 5;
  let qtyScale = 8;
  let quoteScale = 6;
  let minNotional = 100_000_000n; // $100, from hello.fees
  let warmupBars = 0;
  let firstCloseMs = 0n;
  let totalBars: number | null = null;
  let unwindStartMs = 0n;
  let lastCloseMs = 0n; // close time of the window's last bar, when known

  const closes: bigint[] = []; // raw closes, oldest first
  let cash = 0n;
  let qty = 0n;
  let seq = -1;
  let orderNo = 0;
  let awaiting: Awaiting | null = null;
  let swing: Swing | null = null;
  let lastBuildIdx = -1000;
  let lastUnwindIdx = -1000;
  let built = false; // the core is built once; a trim must never re-trigger it
  let seenHello = false;

  const out = process.stdout;

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const type = msg.type as string;

    if (type === 'hello') {
      seenHello = true;
      const symbols = msg.symbols as Array<Record<string, unknown>>;
      const s0 = symbols.find((s) => s.symbol === symbol) ?? symbols[0];
      priceScale = s0.price_scale as number;
      qtyScale = s0.qty_scale as number;
      const capital = msg.capital as Record<string, unknown>;
      quoteScale = capital.quote_scale as number;
      cash = BigInt(capital.quote_units as string);
      const fees = msg.fees as Record<string, unknown>;
      minNotional = BigInt(fees.min_notional_quote_units as string);
      warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
      firstCloseMs = BigInt(msg.first_close_ms as number);
      const dDev = firstCloseMs >= DEV_FIRST_CLOSE_MS
        ? firstCloseMs - DEV_FIRST_CLOSE_MS
        : DEV_FIRST_CLOSE_MS - firstCloseMs;
      const dRace = firstCloseMs >= RACE_FIRST_CLOSE_MS
        ? firstCloseMs - RACE_FIRST_CLOSE_MS
        : RACE_FIRST_CLOSE_MS - firstCloseMs;
      if (dDev <= WINDOW_TOL_MS) totalBars = DEV_BARS;
      else if (dRace <= WINDOW_TOL_MS) totalBars = RACE_BARS;
      else totalBars = null; // unrecognised window: hold to the flatten
      if (totalBars !== null) {
        unwindStartMs = firstCloseMs + BigInt(totalBars - UNWIND_BARS) * 60000n;
        lastCloseMs = firstCloseMs + BigInt(totalBars - 1) * 60000n;
      }
      continue;
    }

    if (type === 'done') {
      // No reply is sent for done. Close the line reader and drop stdin so
      // the process exits instead of waiting for EOF that never comes.
      lines.close();
      process.stdin.destroy();
      break;
    }
    if (type !== 'batch' || !seenHello) continue;

    const batch = msg as unknown as {
      seq: number; t: number;
      bars: Array<{ symbol: string; c: string }>;
      fills: Array<{ client_id: string; status: string }>;
      account: { cash_quote_units: string; positions: Array<{ symbol: string; qty: string }> };
    };
    seq = batch.seq;

    // Confirm (or drop) the one order still awaiting its fill report.
    if (awaiting !== null) {
      const fill = batch.fills.find((f) => f.client_id === awaiting!.id);
      if (fill !== undefined) {
        if (fill.status === 'filled') {
          if (awaiting.kind === 'trim') swing = { kind: 'trim', px: awaiting.px, idx: awaiting.idx };
          else if (awaiting.kind === 'rebuy' || awaiting.kind === 'close') swing = null;
        }
        awaiting = null; // filled or rejected: either way it is settled
      }
    }

    // Fold the account in (authoritative) and the new close, if any.
    cash = BigInt(batch.account.cash_quote_units);
    const pos = batch.account.positions.find((p) => p.symbol === symbol);
    qty = pos === undefined ? 0n : BigInt(pos.qty);
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    const orders: Order[] = [];
    const close = closes.length > 0 ? closes[closes.length - 1] : null;
    const idx = closes.length - 1;

    // One order in flight at most; warm-up and indicator build trade nothing.
    // Never order on the window's last batch: the harness rejects it
    // (after_end), so a known window's final bar only ever gets an empty reply.
    const lastBatch = totalBars !== null && BigInt(batch.t) >= lastCloseMs;
    if (awaiting === null && close !== null && !lastBatch && seq >= warmupBars && closes.length >= WARMUP_CLOSES) {
      const posValue = valueOf(qty, close, priceScale, qtyScale, quoteScale);
      const equity = cash + posValue;
      const weightBps = equity > 0n ? (posValue * 10000n) / equity : 0n;
      // Returns in tenths of a basis point: plain integer bps would truncate
      // 15.9 bps to 15 and miss a strict "> 15 bps" trigger.
      const ret = (k: number): bigint | null => {
        if (closes.length <= k) return null;
        const now = closes[closes.length - 1];
        const then = closes[closes.length - 1 - k];
        return ((now - then) * 100000n) / then;
      };

      const id = `o${++orderNo}`;
      const buyChunk = (): Order => ({
        side: 'buy', client_id: id, symbol,
        notional_quote_units: minNotional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      // Quantity worth ~0.5% above the $100 minimum at the latest close, so
      // integer truncation in the harness can never push it below minimum
      // (truncation loses under a micro-USDC; the buffer is $0.50).
      // Selling the whole position is always allowed, whatever its size.
      const sellChunkQty = (): bigint => {
        const target = (minNotional * 1005n) / 1000n;
        const q = ceilDiv(
          target * 10n ** BigInt(qtyScale + priceScale),
          close * 10n ** BigInt(quoteScale),
        );
        return q >= qty ? qty : q;
      };
      const sellChunk = (): Order => ({
        side: 'sell', client_id: id, symbol,
        qty: sellChunkQty().toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });

      if (totalBars !== null && BigInt(batch.t) >= unwindStartMs) {
        // Unwind: close any open swing first, then sell the core in chunks.
        // A trim whose rebuy the cash cannot fund is abandoned instead:
        // the core simply stays $100 light, and the unwind sells proceed.
        if (swing !== null && swing.kind === 'trim' && cash < minNotional) swing = null;
        if (swing !== null) {
          orders.push(buyChunk());
          awaiting = { id, kind: 'close', px: close, idx };
        } else if (qty > 0n && idx - lastUnwindIdx >= UNWIND_GAP_BARS) {
          orders.push(sellChunk());
          awaiting = { id, kind: 'unwind', px: close, idx };
          lastUnwindIdx = idx;
        }
      } else if (!built && posValue < CORE_TARGET_QUOTE) {
        // Build the core in $100 chunks, a few bars apart. Once the core is
        // complete this branch never runs again: a later trim that drops the
        // position below target must close through the swing logic, not by
        // rebuilding (rebuilding would spend the trim's cash and wedge the
        // swing open with nothing left to rebuy it with).
        if (cash >= minNotional && idx - lastBuildIdx >= BUILD_GAP_BARS) {
          orders.push(buyChunk());
          awaiting = { id, kind: 'build', px: close, idx };
          lastBuildIdx = idx;
          if (posValue + minNotional >= CORE_TARGET_QUOTE) built = true;
        }
      } else if (swing === null) {
        // Open one $100 trim: a stalling spike, with most of the core held.
        const r10 = ret(SELL_LOOKBACK);
        const stalled = closes.length >= 2 && closes[closes.length - 1] < closes[closes.length - 2];
        if (r10 !== null && r10 > SELL_THR_TENTHS && stalled && weightBps > 8500n && posValue >= 2n * minNotional) {
          orders.push(sellChunk());
          awaiting = { id, kind: 'trim', px: close, idx };
        }
      } else {
        // Close the open trim: on its target drop, or after 25 bars.
        const age = idx - swing.idx;
        const dropTenths = ((swing.px - close) * 100000n) / swing.px;
        if (dropTenths >= REBUY_DROP_TENTHS || age >= SWING_MAX_BARS) {
          if (cash >= minNotional) {
            orders.push(buyChunk());
            awaiting = { id, kind: 'rebuy', px: close, idx };
          } else {
            swing = null; // no cash to rebuy with; abandon the trim
          }
        }
      }
    }

    out.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  }
}

// Quote value of a quantity at a price, in quote units (integer math).
function valueOf(qty: bigint, price: bigint, priceScale: number, qtyScale: number, quoteScale: number): bigint {
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
