// Solana memecoin paper-trading bot — dip-buyer.
//
// v3a lesson (measured on the dev window): -1.81 SOL over 614 round trips.
// Buying newborn coins at the first print loses to the replay's 2-slot
// latency: prices whip more than the entry edge inside two slots, and most
// coins only fall after their first pump. v3b buys the other side of that
// shape: a coin that already pumped, fell >=20% off its peak, and just
// printed a buy — the bounce. A latency-aware offline replay of the kit's
// own dev dataset ranked this entry best of all shapes tried (about
// -0.0006 SOL per trade vs -0.0034 for the v2 sniper shape), because
// entries land in calmer moments: far fewer fills are refused for
// slippage, and the entry price sits below the recent high instead of on
// top of it.
//
// Execution rules carried over from v3a, because the kit's replay engine
// (harness/harness-src.tar.gz) resolves an order decided on slot s at s+2
// and REJECTS the fill when its output is worse than the decision-time
// reserves would give by more than max_slippage_bps:
//   - sell slippage 30%: exits must LAND during a crash; a fill 20% worse
//     than the decision price still beats holding the bag to -50%.
//   - buy slippage 3%: a fill that ran >3% in two slots is a top, not an
//     entry; a rejected buy costs nothing, so let the gate protect us.
//   - exits: take profit +30%, stop-loss -10%, trailing stop armed at
//     +30% (fires after giving back 25% of the peak), stale timeout ~40
//     min below breakeven to free the slot.
// A round trip pays ~1.25% of trade value per leg plus a flat 105,000
// lamports per transaction, so exits never chase moves near the fee floor.
//
// Everything is a pure deterministic function of the replayed state: no
// randomness, no clock, no network. Two runs on the same data answer
// byte for byte alike.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- Tunables (all in lamports / basis points / slots; Solana ~2.5 slots/s) ----
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 20n) / 100n; // 0.20 SOL per buy
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // skip if the size cap < 0.01 SOL
const BUY_SLIPPAGE_BPS = 300; // 3%: refuse to chase a pump that ran in latency
const SELL_SLIPPAGE_BPS = 3000; // 30%: exits must land, even in a crash

const MIN_TRADES_TO_ENTER = 3; // need a peak and a dip to read
const MAX_TRADES_TO_ENTER = 60; // only coins still in their early life
const MAX_AGE_SLOTS = 14400; // ~4h after creation; older coins are stale
const ENTRY_DIP_BPS = 8000; // price <= 80% of the peak seen so far
const MIN_REAL_SOL = 5; // only coins with >= 5 SOL real reserves: liquid enough that the dip is a pullback, not a death rattle
const TAKE_PROFIT_BPS = 13000; // sell all at +30% on cost
const TRAIL_ARM_BPS = 13000; // trailing stop arms once up 30% ...
const TRAIL_GIVEBACK_BPS = 7500; // ...and fires at 75% of the peak value ratio
const STOP_LOSS_BPS = 9000; // hard stop: sell all at -10% on cost
const STALE_SLOTS = 6000; // ~40 min held without progress -> free the slot
const STALE_EXIT_BPS = 10000; // ...unless at or above breakeven already

/** Price of one token in SOL (float; deterministic for identical inputs). */
function priceSol(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

interface CoinStat {
  peakPrice: number; // highest trade price seen so far
  trades: number;
  lastWasBuy: boolean; // the latest trade seen on this coin was a buy
  createdSlot: number | null;
  decided: boolean; // entry decision already taken (bought or passed)
}

interface Held {
  buySlot: number;
  peakRatioBps: number; // best mark-to-cost seen, in bps (10000 = breakeven)
}

const coins = new Map<string, CoinStat>();
const held = new Map<string, Held>();

await runBot({
  onBatch(state: BotState, batch: Batch): Array<BuyInput | SellInput> {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];

    // ---- Fold this batch's trades into per-coin stats. ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        let c = coins.get(e.mint);
        if (c === undefined) {
          c = { peakPrice: 0, trades: 0, lastWasBuy: false, createdSlot: e.slot, decided: false };
          coins.set(e.mint, c);
        } else if (c.createdSlot === null) {
          c.createdSlot = e.slot;
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let c = coins.get(e.mint);
      if (c === undefined) {
        c = { peakPrice: 0, trades: 0, lastWasBuy: false, createdSlot: null, decided: false };
        coins.set(e.mint, c);
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const p = priceSol(curve);
      if (p <= 0) continue;
      if (p > c.peakPrice) c.peakPrice = p;
      c.trades += 1;
      c.lastWasBuy = e.is_buy;
    }

    // ---- Exits first: free slots and lock in winners before buying more. ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = priceSol(curve);
      if (p <= 0) continue;
      const valueSol = (Number(pos.token_amount) * p) / 1e9; // tokens * SOL/token
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol <= 0) continue;
      const ratioBps = Math.floor((valueSol / costSol) * 10000);

      let h = held.get(mint);
      if (h === undefined) {
        h = { buySlot: state.slot, peakRatioBps: ratioBps };
        held.set(mint, h);
      }
      if (ratioBps > h.peakRatioBps) h.peakRatioBps = ratioBps;

      // Take profit at +30%: bank the bounce, free the slot for the next coin.
      if (ratioBps >= TAKE_PROFIT_BPS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
      // Hard stop-loss at -10%: a dip that keeps dipping is a falling knife.
      if (ratioBps <= STOP_LOSS_BPS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
      // Trailing stop: armed at +30%, fires after giving back 25% of the peak.
      if (h.peakRatioBps >= TRAIL_ARM_BPS && ratioBps <= Math.floor((h.peakRatioBps * TRAIL_GIVEBACK_BPS) / 10000)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
      // Stale: held ~40 min without reaching breakeven -> sell, free the slot.
      if (state.slot - h.buySlot >= STALE_SLOTS && ratioBps < STALE_EXIT_BPS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
    }

    // ---- Entries: buy the dip after a pump, on the first buy print. ----
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Orders already queued this batch (exits) count against the per-batch cap.
    let budget = caps.max_orders_per_batch - orders.length;
    if (slots > 0 && budget > 0) {
      for (const e of batch.events) {
        if (budget <= 0 || slots <= 0) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const c = coins.get(e.mint);
        if (c === undefined || c.decided) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) {
          c.decided = true;
          continue;
        }
        // Age gate: early-life coins only.
        if (c.createdSlot !== null && state.slot - c.createdSlot > MAX_AGE_SLOTS) {
          c.decided = true;
          continue;
        }
        if (c.trades < MIN_TRADES_TO_ENTER || c.trades > MAX_TRADES_TO_ENTER) continue;
        const p = priceSol(curve);
        if (p <= 0 || c.peakPrice <= 0) continue;
        // The dip: price at most 80% of the peak seen so far.
        if (p * 10000 > c.peakPrice * ENTRY_DIP_BPS) continue;
        // Liquidity: only coins with >= 5 SOL of real reserves. Thin curves
        // whip more than the entry edge inside the 2-slot latency; liquid
        // coins bounce cleaner and refuse fewer fills for slippage.
        if (Number(curve.real_quote_reserves) / 1e9 < MIN_REAL_SOL) continue;
        // The bounce: the latest trade on this coin must be a buy.
        if (!c.lastWasBuy) continue;
        // Size gate: the 1%-of-real-reserve cap must allow a meaningful buy.
        const cap = state.maxBuyLamports(e.mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        c.decided = true;
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        slots -= 1;
        budget -= 1;
      }
    }

    // Drop bookkeeping for coins that completed or aged out.
    for (const [mint, c] of coins) {
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) coins.delete(mint);
      else if (c.decided && !state.positions.has(mint) && !held.has(mint)) {
        if (c.createdSlot !== null && state.slot - c.createdSlot > MAX_AGE_SLOTS) coins.delete(mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    return orders;
  },
});
