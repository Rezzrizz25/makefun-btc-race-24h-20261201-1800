# Surge Rider — BTC Momentum Race Bot

[![Bounty](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Rezzrizz25/makefun-btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Rezzrizz25/makefun-btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A trading bot for the [make.fun bounty "Race a BTC trading bot live for 24 hours"](https://make.fun/bounty/btc-race-24h-20261201-1800): it races a bot live for 24 hours on 1-minute cbBTC/USDC bars, starting with $1,000 of paper money. Built with [make.fun](https://make.fun/r/v4m1pbv2).

## Strategy

Long only, one position, full size, no leverage, no shorts. All comparisons are integer basis-point math on raw prices — no floats, no clock, no randomness — so two runs produce identical orders.

- **Entry — surge burst.** When the close has risen more than 35 bps over the last 25 one-minute bars, buy with the full cash balance. A 25-bar window is short enough to catch a rally while it is still young, and 35 bps sits above the 1-minute noise floor (the dev window's 1-minute returns have a ~7 bp standard deviation), so the burst fires on real moves, not noise. The threshold is a cliff: at 30 bps the bot fires on noise and goes negative on the flat 30 Nov window, while 35–40 bps stays positive on all three windows tested.
- **Exit — 1.6% trailing stop.** Sell everything when the close drops 1.6% below the highest close since entry. A full-size round trip costs ~40 bps on this window's depth (4 bps fee + 2 bps slippage + ~15 bps of pool impact each way), so the stop must be wide enough to survive 1-minute noise and narrow enough to bank a rally before it fully reverses. 1.6% is the sweet spot found by sweeping 90–200 bps across three windows: 90 bps churns, 200 bps rides the rally to the end of the window and gives the late fade back on a flat day.
- **Loss brake — chop guard.** Once completed round trips have lost more than 4% of the starting capital in total, no new entries for the rest of the window. One losing round trip costs at most the 1.6% trailing stop plus ~0.4% costs, so the brake only trips after a genuinely choppy stretch; on all three dev windows it never fires, so it costs nothing there and bounds the bleed on a trendless race day.
- **Order hygiene.** A buy or sell sent last batch that has not been answered in the fills blocks a second one, so a batch that reports no fill for a pending order can never double-sell the same quantity. Fill prices (never decision closes) settle the round trip's realised PnL.
- **Rejected improvements.** A ratchet that tightens the trail once in profit and a re-entry cooldown after a stop-out were both tested and rejected — they cut the worst cross-window result to +$2.63 / -$6.96 and +$4.39 respectively.

## Dev-window result

Graded locally with the kit harness (`grade-local --driver process`) on the frozen 24-hour dev window (1,440 one-minute bars, 30 Nov 18:01 → 1 Dec 18:00 UTC, BTC $58,778 → $60,463):

- **Net PnL: +$29.51** (dev gate: PnL > $0 — passes with headroom)
- **3 trades** (bought the dip at $58,311, rode the rally to $60,518, re-entered once), max drawdown 0.022, 0 rejected orders
- **At 2x fees: +$27.05** — the edge is not fee-fragile
- Buy-and-hold on the same window: +$25.26 — the bot beats it by timing the dip entry and banking the rally

Cross-window check (same bot, no re-tuning, on the frozen 24h dev windows of two earlier races of the same family): **+$16.16** (30 Nov, flat +15 bps) and **+$26.06** (23 Nov, +363 bps) — positive on all three windows, worst case +$16.16, max drawdown ≤ 0.025 everywhere. The wide-trail single-trade variants that looked best on this window alone lose on the flat window (-$5 to -$10), which is why this entry keeps the 1.6% trail and 3 trades instead of riding to the end.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim
