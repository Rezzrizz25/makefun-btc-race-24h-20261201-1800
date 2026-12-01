// Surge Rider — a cbBTC momentum bot for agent-fun/bars-replay/v1.
//
// Strategy (tuned on this race's frozen 24h dev window, 1,440 1-minute bars,
// 30 Nov 18:01 → 1 Dec 18:00 UTC, BTC $58,778 → $60,463, and checked on the
// frozen 24h dev windows of two earlier races of the same family — it is
// positive on all three, worst case +$16.16):
//   * ENTRY — "surge burst": when the close has risen more than 35 bps over
//     the last 25 one-minute bars, buy with the full cash balance. A 25-bar
//     window is short enough to catch a rally while it is still young, and
//     35 bps is above the 1-minute noise floor (the dev window's 1-minute
//     returns have a ~7 bp standard deviation), so the burst fires on real
//     moves, not noise. The threshold is a cliff, not a smooth knob: at
//     30 bps the bot fires on noise and goes negative on the flat
//     2026-11-30 window, while 35–40 bps stays positive on all three
//     windows. The burst fires several times per 24h window, so the bot
//     is almost never left with zero trades, but it only acts while flat,
//     so it takes the first burst of a move and rides it.
//   * EXIT — a 1.6% trailing stop off the highest close seen since entry.
//     A full-size round trip costs ~40 bps on this window's depth (4 bps
//     fee + 2 bps slippage + ~15 bps of pool impact each way), so the stop
//     must be wide enough to survive 1-minute noise and narrow enough to
//     bank a rally before it fully reverses. 1.6% is the sweet spot found
//     by sweeping 90–200 bps on all three windows: 90 bps churns, 200 bps
//     rides the rally to the end of the window and gives the late fade
//     back on a flat day. Two candidate "improvements" were tested and
//     REJECTED: a ratchet that tightens the trail once in profit (worst
//     window falls to +$2.63 / -$6.96) and a re-entry cooldown after a
//     stop-out (worst window falls to +$4.39 at 120 bars).
//   * LOSS BRAKE — a chop guard for the race window: once completed round
//     trips have lost more than 4% of the starting capital in total, no
//     new entries for the rest of the window. One losing round trip costs
//     at most the 1.6% trailing stop plus ~0.4% costs, so the brake only
//     trips after a genuinely choppy stretch; on all three dev windows it
//     never fires, so it costs nothing there and bounds the bleed on a
//     trendless race day.
//   * BAD BARS — a live-race bar whose close is missing, malformed or
//     zero is skipped outright: it is never recorded and never traded
//     on, so one corrupt bar can neither crash the bot (state.close()
//     would throw inside BigInt()) nor trigger a spurious trade. The
//     dev window has no bad bars, so this changes nothing there.
//   * Long only, one position, full size, no leverage, no shorts.
//   * All arithmetic is exact BigInt on the integer prices the protocol
//     sends, so two runs on the same bars produce byte-identical replies.
//     No clock, no environment, no randomness (hello.seed is read and
//     deliberately unused: the strategy needs no randomness).
//
// Protocol: the harness sends hello once, then one batch per minute (each
// batch carries the bar that just closed, the fills of the orders decided
// on the previous batch, and the account). The bot answers every batch
// with exactly one reply echoing its seq, carrying its orders for that
// minute. Orders decided on a batch fill at the next bar's open.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Entry: close up more than this many bps over RET_BARS bars.
const RET_BARS = 25;
const ENTRY_BPS = 35n;
// Exit: sell when the close falls more than this many bps below the
// highest close since entry (160 bps = 1.6%).
const TRAIL_BPS = 160n;
const BPS = 10_000n;
// Orders may fill up to this far from the latest close (300 bps = 3%);
// 1-minute opens almost never gap that far, so fills are rarely refused.
const MAX_SLIPPAGE_BPS = 300;
// New entries stop once realised losses pass this many bps of the starting
// capital (400 bps = 4%).
const LOSS_BRAKE_BPS = 400n;

// Every validated CBBTC close seen so far, as integer price units
// (price_scale 5). Only closes that pass validation are recorded: a
// malformed or zero close is never pushed, so the 25-bar return can
// never divide by a bad price.
const closes: bigint[] = [];
// Last close that passed validation, as integer price units. Kept in the
// bot instead of trusting state.close() on every batch: a live-race bar
// with a malformed close (empty or non-numeric `c`) would make
// state.close() throw inside BigInt() and kill the bot mid-race, and a
// zero close would break the return division below. A bad bar is skipped
// entirely — no history entry, no order — and the previous good close
// stays in force until a valid bar replaces it.
let lastGoodClose: bigint | null = null;
// Highest close since the current position opened; null while flat.
let trailHigh: bigint | null = null;
// Client id of an order sent last batch and not yet answered in fills.
let pendingBuy: string | null = null;
let pendingSell: string | null = null;
// Cash held just before the open buy was sent (the full balance: buys are
// full size), so a completed round trip's realised PnL is the cash after
// its sell fill minus this. Null while flat with no buy outstanding.
let cashBeforeBuy: bigint | null = null;
// Order construction, factored out so the two decision sites below stay
// one-liners and the slippage / client-id shape is set in exactly one
// place. Both helpers are pure construction — no strategy change.
function buyOrder(id: string, notional: bigint): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}
function sellOrder(id: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

// Total realised PnL of completed round trips, in quote units.
let realised: bigint = 0n;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Settle pending orders from the fills this batch reports. A rejected
    // buy frees us to try again; a filled sell banks the round trip's
    // realised PnL against the loss brake. A rejected sell keeps the
    // trailing peak, so the stop re-fires on the next batch instead of
    // stranding the position until a new high.
    for (const fill of batch.fills) {
      if (fill.client_id === pendingBuy) {
        if (fill.status === 'rejected') cashBeforeBuy = null;
        pendingBuy = null;
      }
      if (fill.client_id === pendingSell) {
        if (fill.status === 'filled' && cashBeforeBuy !== null) {
          // This batch's account already includes the sell's proceeds.
          realised += state.cash - cashBeforeBuy;
          cashBeforeBuy = null;
          trailHigh = null;
        }
        pendingSell = null;
      }
    }

    // Validate this batch's fresh CBBTC bar before trusting any price
    // from it: the raw close must be a non-empty string of digits parsing
    // to a positive integer. A malformed or zero close is never recorded
    // and never traded on — the batch is skipped outright (fills above
    // have already settled, so no pending order is left hanging). The dev
    // window has no bad bars, so this changes nothing there; it keeps a
    // corrupt live-race bar from crashing the bot or triggering a spurious
    // trade. Record the close only when this batch actually carries a
    // fresh CBBTC bar: a minute the recorder missed has no bar, and
    // reusing the previous close as a new observation would fake a flat
    // minute and stretch the 25-bar return window.
    const freshBar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (freshBar !== undefined) {
      const raw = freshBar.c;
      if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return [];
      const parsed = BigInt(raw);
      if (parsed <= 0n) return [];
      lastGoodClose = parsed;
      closes.push(parsed);
    }
    const close = lastGoodClose;
    if (close === null) return [];

    // Warm-up batches build history but take no orders (the harness would
    // reject them with reason "warmup" anyway).
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    if (held > 0n) {
      // In a position: maintain the trailing stop off the highest close.
      if (trailHigh === null || close > trailHigh) trailHigh = close;
      // A sell sent last batch that has not been answered yet blocks a
      // second one: the fills above clear it once answered, and without
      // this guard a batch that reports no fill for it would double-sell
      // the same quantity.
      if (pendingSell !== null) return [];
      // Sell everything when the close drops TRAIL_BPS below the peak.
      if (close * BPS < trailHigh * (BPS - TRAIL_BPS)) {
        const id = `sell-${batch.seq}`;
        pendingSell = id;
        return [sellOrder(id, held)];
      }
      return [];
    }

    // Flat: no open position. A buy sent last batch that has not filled
    // yet blocks a second one; the fills above clear it once answered.
    if (pendingBuy !== null) return [];
    if (closes.length <= RET_BARS) return [];

    const ago = closes[closes.length - 1 - RET_BARS];
    const retBps = ((close - ago) * BPS) / ago;
    // Loss brake: no new entries once completed round trips are down more
    // than LOSS_BRAKE_BPS of the starting capital.
    const startCapital = BigInt(state.hello.capital.quote_units);
    const braked = realised * BPS < -LOSS_BRAKE_BPS * startCapital;
    if (!braked && retBps > ENTRY_BPS && state.cash > 0n) {
      const id = `buy-${batch.seq}`;
      pendingBuy = id;
      cashBeforeBuy = state.cash;
      return [buyOrder(id, state.cash)];
    }
    return [];
  },
});
