// Quiet Accumulation Sprinter — a deterministic paper-trading bot for the
// pumpfun-replay/v2 harness (hello / batch / orders, one reply per slot).
//
// Idea, from analysing the published dev window: chasing a young coin's first
// burst loses after the 2-slot latency and ~1.25% curve fees each way. The
// pocket that behaved better was a coin that has survived its launch
// (100-2000 slots old), holds at least 6 SOL of real reserve, and is being
// quietly accumulated: over the last 60 slots at least 14 distinct buyers
// brought in over 1 SOL net, yet the price barely moved (|change| < 5%).
// Buyers arriving without the price running away is the entry; the exit is
// mechanical — a 6% stop, a trailing stop armed at +6% that gives back at
// most 4% from the peak, and a hard 200-slot time stop. No fixed take-profit:
// the winners in this pocket are the ones that keep going.
//
// Sizing: stake is the harness cap (1% of real reserve) up to 0.12 SOL, never
// below 0.011 SOL so a filled round trip clears the 0.01 SOL guardrail, at
// most one entry per coin, at most the harness's open-position cap. A pace
// guard watches filled buys against elapsed slots: if the bot is behind the
// pace needed for 20 round trips in a 6-hour final, it relaxes the entry
// filter in two tiers at smaller stakes rather than miss the guardrail.
//
// Deterministic: no clock, no randomness, no environment, no network. Every
// decision is a pure function of the batches seen so far.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Primary entry filter (quiet accumulation).
const AGE_MIN = 100;
const AGE_MAX = 2000;
const RESERVE_MIN_SOL = 6;
const WINDOW = 60; // slots of flow history
const DISTINCT_BUYERS_MIN = 14;
const NET_INFLOW_MIN_SOL = 1;
const PRICE_DRIFT_MAX = 0.05;
const STAKE_CAP_SOL = 0.12;
const STAKE_MIN_SOL = 0.011;

// Exits.
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.06;
const TRAIL_GIVEBACK = 0.04;
const MAX_HOLD_SLOTS = 200;

interface FlowTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  createdSlot: number;
  creator: string;
  initialPrice: number;
  peakPrice: number;
  lastPrice: number;
  flow: FlowTrade[];
  // (slot, price) samples over the same window as the flow, for drift.
  samples: { slot: number; price: number }[];
}

interface PositionState {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  exitPending: boolean;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const entered = new Set<string>(); // one entry per coin, ever
const pendingBuys = new Set<string>();
let firstSlot: number | null = null;
let filledBuys = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Track fills: count filled buys for the pace guard, open position state.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuys.delete(fill.mint);
        if (fill.status === 'filled') {
          filledBuys += 1;
          const tokens = Number(fill.token_amount);
          const spent = Number(fill.quote_lamports);
          const mint = mints.get(fill.mint);
          positions.set(fill.mint, {
            // spent includes the ~1.25% curve fee; strip it so returns are
            // measured price-to-price, like the exit thresholds assume.
            entryPrice: tokens > 0 ? (spent / tokens) * 0.9875 : (mint?.lastPrice ?? 0),
            entrySlot: fill.slot,
            peakPrice: mint?.lastPrice ?? 0,
            exitPending: false,
          });
        }
      } else if (fill.status !== 'filled') {
        const pos = positions.get(fill.mint);
        if (pos) pos.exitPending = false; // rejected/failed sell: try again
      } else {
        positions.delete(fill.mint);
      }
    }

    // Fold this batch's events into per-mint state.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        mints.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          initialPrice: p,
          peakPrice: p,
          lastPrice: p,
          flow: [],
          samples: [],
        });
      } else if (e.event === 'TradeEvent') {
        let mint = mints.get(e.mint);
        if (!mint) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          mint = {
            createdSlot: e.slot,
            creator: e.creator,
            initialPrice: p,
            peakPrice: p,
            lastPrice: p,
            flow: [],
            samples: [],
          };
          mints.set(e.mint, mint);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        mint.lastPrice = p;
        if (p > mint.peakPrice) mint.peakPrice = p;
        mint.flow.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(e.quote_amount) / LAMPORTS,
          user: e.user,
        });
        while (mint.flow.length > 0 && mint.flow[0].slot <= slot - WINDOW) mint.flow.shift();
        mint.samples.push({ slot: e.slot, price: p });
        while (mint.samples.length > 0 && mint.samples[0].slot <= slot - WINDOW) mint.samples.shift();
        touched.add(e.mint);
      }
    }

    // Exits first, so a freed slot can be reused in the same reply.
    for (const [mintId, pos] of positions) {
      const holding = state.positions.get(mintId);
      const mint = mints.get(mintId);
      if (!holding || holding.token_amount === 0n || !mint || pos.exitPending) continue;
      const curve = state.curves.get(mintId);
      if (curve?.complete) continue; // harness closes completed curves itself
      const price = mint.lastPrice;
      if (price > pos.peakPrice) pos.peakPrice = price;
      if (pos.entryPrice <= 0) continue;
      const ret = price / pos.entryPrice - 1;
      const peakRet = pos.peakPrice / pos.entryPrice - 1;
      const giveback = pos.peakPrice > 0 ? price / pos.peakPrice - 1 : 0;
      const held = slot - pos.entrySlot;
      if (
        ret <= STOP_LOSS ||
        (peakRet >= TRAIL_ARM && giveback <= -TRAIL_GIVEBACK) ||
        held >= MAX_HOLD_SLOTS
      ) {
        orders.push({
          side: 'sell',
          mint: mintId,
          token_amount: holding.token_amount,
          max_slippage_bps: 10000,
        });
        pos.exitPending = true;
      }
    }

    // Entries.
    const elapsed = slot - firstSlot;
    const buysDone = filledBuys + pendingBuys.size;
    const behindTier1 = elapsed > 25_000 && buysDone < elapsed / 4500;
    const behindTier2 = elapsed > 60_000 && buysDone < elapsed / 5500;
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    for (const mintId of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (entered.has(mintId) || pendingBuys.has(mintId) || positions.has(mintId)) continue;
      const mint = mints.get(mintId);
      const curve = state.curves.get(mintId);
      if (!mint || !curve || curve.complete) continue;
      const age = slot - mint.createdSlot;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;

      // Flow over the last WINDOW slots.
      let buySol = 0;
      let sellSol = 0;
      const buyers = new Set<string>();
      let oldestPrice = 0;
      for (const t of mint.flow) {
        if (t.isBuy) {
          buySol += t.sol;
          buyers.add(t.user);
        } else {
          sellSol += t.sol;
        }
      }
      const netSol = buySol - sellSol;
      oldestPrice = mint.samples.length > 0 ? mint.samples[0].price : mint.lastPrice;
      const drift = oldestPrice > 0 ? mint.lastPrice / oldestPrice - 1 : 0;

      let stakeCap = 0;
      if (
        age >= AGE_MIN && age <= AGE_MAX &&
        reserveSol >= RESERVE_MIN_SOL &&
        buyers.size >= DISTINCT_BUYERS_MIN &&
        netSol > NET_INFLOW_MIN_SOL &&
        Math.abs(drift) < PRICE_DRIFT_MAX
      ) {
        stakeCap = STAKE_CAP_SOL;
      } else if (
        behindTier1 &&
        age >= 60 && age <= 3000 &&
        reserveSol >= 3 &&
        buyers.size >= 10 &&
        netSol > 0.5 &&
        Math.abs(drift) < 0.08
      ) {
        stakeCap = 0.05;
      } else if (
        behindTier2 &&
        age >= 30 && age <= 3000 &&
        reserveSol >= 2 &&
        netSol > 0.5 &&
        buyers.size >= 6 &&
        mint.initialPrice > 0 &&
        mint.lastPrice / mint.initialPrice < 4
      ) {
        stakeCap = 0.03;
      } else {
        continue;
      }

      const cap = state.maxBuyLamports(mintId);
      let stake = BigInt(Math.round(stakeCap * LAMPORTS));
      if (stake > cap) stake = cap;
      if (stake < BigInt(Math.round(STAKE_MIN_SOL * LAMPORTS))) continue;
      if (free < stake + tx) continue;
      // Wide slippage: a tight cap rejects exactly the buys whose price is
      // already moving our way during the latency slots.
      orders.push({ side: 'buy', mint: mintId, quote_lamports: stake, max_slippage_bps: 10000 });
      entered.add(mintId);
      pendingBuys.add(mintId);
      free -= stake + tx;
      openSlots -= 1;
    }

    return orders;
  },
});

