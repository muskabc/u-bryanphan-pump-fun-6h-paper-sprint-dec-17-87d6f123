// Quiet Ferry: a selective, small-ticket paper trader for pump.fun bonding curves.
//
// Design notes (from the shape of this market, not from any single window):
//  - Most coins bleed after a burst of buying; the median follow-through is negative and
//    only a fat right tail pays. So entries demand strong-but-not-extended buy flow on
//    already-liquid curves, losers are cut quickly, and winners are given a trailing
//    exit instead of a fixed take-profit so the tail can actually arrive.
//  - Round-trip fees (~1.25% a side) plus the per-order tx fee punish churn, so tickets
//    are few and sized to the curve (never near the 1%-of-real-reserve cap).
//  - The 20-coin / 0.01 SOL round-trip guardrail is handled by a separate qualification
//    sleeve: tiny 0.012 SOL round trips on the most liquid curves available, sold as
//    soon as the buy fill is known. Its expected cost is roughly the fees on 0.24 SOL
//    of volume, and it never blocks more than two of the five position slots.
//  - Everything is deterministic: decisions depend only on batch contents and slots.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- qualification sleeve ----
const QUAL_TARGET = 20; // distinct coins with a >=0.01 SOL round trip
const QUAL_TICKET = 12_000_000n; // 0.012 SOL, just over the guardrail minimum
const QUAL_MIN_REAL = 3 * SOL; // cap is 1% of real reserve, so 0.012 needs >=1.2 SOL
const QUAL_MAX_CONCURRENT = 2;

// ---- main sleeve ----
const MAIN_MAX_CONCURRENT = 3;
const MAIN_MIN_REAL = 20 * SOL;
const MAIN_MAX_REAL = 72 * SOL; // near-complete curves gap too violently
const MAIN_TICKET_CAP = 0.22 * SOL;
const TRAIL_SLOTS = 60; // flow window: ~24 seconds of chain time
const MIN_TRAIL_TRADES = 8;
const MIN_BUYERS = 6;
const MIN_BUY_SHARE = 0.85;
const MIN_TRAIL_BUY_SOL = 1.6;
const MAX_TRAIL_RISE = 0.10; // strong flow, price not yet extended
const MIN_AGE_SLOTS = 3000; // skip the first ~7 minutes of a coin's life
const STOP_RATIO = 0.965; // mark value / cost, fees already inside cost
const TRAIL_ARM = 1.12; // trailing exit arms after +12%
const TRAIL_GIVEBACK = 0.88; // ...and exits 12% below the peak mark
const TAKE_PROFIT = 1.7;
const TIME_STOP_SLOTS = 450; // ~6 minutes to prove itself
const HARD_HOLD_SLOTS = 3000;
const DEAD_SLOTS = 600; // no trades at all while underwater: leave
const MINT_COOLDOWN = 1500;
const EQUITY_FLOOR = 8.5 * SOL; // stop opening main trades if equity sags here

interface Tick {
  slot: number;
  price: number; // lamports per token base unit
  buySol: number;
  sellSol: number;
  user: string;
}

interface Held {
  kind: 'qual' | 'main';
  decidedSlot: number;
  peakRatio: number;
  sellSent: boolean;
}

const ticks = new Map<string, Tick[]>();
const lastTradeSlot = new Map<string, number>();
const held = new Map<string, Held>();
const orderKind = new Map<string, 'qual' | 'main'>();
const buyFilled = new Map<string, bigint>();
const sellFilled = new Set<string>();
const cooldownUntil = new Map<string, number>();
let firstSlot = -1;
let seq = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function qualDoneCount(): number {
  let n = 0;
  for (const [mint, amt] of buyFilled) {
    if (amt >= 10_000_000n && sellFilled.has(mint)) n++;
  }
  return n;
}

function qualInFlight(): number {
  let n = 0;
  for (const h of held.values()) if (h.kind === 'qual') n++;
  return n;
}

function mainInFlight(state: BotState): number {
  let n = 0;
  for (const h of held.values()) if (h.kind === 'main') n++;
  // buys still pending count too, via state
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && orderKind.get(p.order.client_id) === 'main' && !held.has(p.order.mint)) n++;
  }
  return n;
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const c = state.curves.get(mint);
    if (c) total += Number(pos.token_amount) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
  }
  return total;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // --- fold fills into our bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (h) h.sellSent = false; // rejected/failed sell: retry next batch
        }
        continue;
      }
      if (f.side === 'buy') {
        const prev = buyFilled.get(f.mint) ?? 0n;
        buyFilled.set(f.mint, prev + BigInt(f.quote_lamports));
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            kind: orderKind.get(f.client_id) ?? 'main',
            decidedSlot: f.decided_slot,
            peakRatio: 1,
            sellSent: false,
          });
        }
      } else {
        sellFilled.add(f.mint);
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          cooldownUntil.set(f.mint, slot + MINT_COOLDOWN);
        }
      }
    }
    // positions the harness closed for us (complete/flatten) leave `held`;
    // a mint whose buy is still pending keeps its slot reservation
    const pendingNow = new Set<string>();
    for (const p of state.pending.values()) pendingNow.add(p.order.mint);
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingNow.has(mint)) held.delete(mint);
    }

    // --- record this batch's trades ---
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedNow.add(e.mint);
      lastTradeSlot.set(e.mint, e.slot);
      const q = Number(BigInt(e.quote_amount)) / SOL;
      let arr = ticks.get(e.mint);
      if (!arr) {
        arr = [];
        ticks.set(e.mint, arr);
      }
      arr.push({
        slot: e.slot,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        buySol: e.is_buy ? q : 0,
        sellSol: e.is_buy ? 0 : q,
        user: e.user,
      });
      // keep only a trailing window plus a little slack
      while (arr.length > 0 && arr[0].slot < slot - 400) arr.shift();
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits ---
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (!h || h.sellSent || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const mark = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = pos.cost_lamports > 0n ? mark / Number(pos.cost_lamports) : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.decidedSlot;
      let exit = false;
      let slippage = 800;
      if (h.kind === 'qual') {
        exit = age >= 3; // fill is known; close the round trip promptly
        slippage = 500;
      } else if (ratio <= STOP_RATIO) {
        exit = true;
        slippage = 1500;
      } else if (ratio >= TAKE_PROFIT) {
        exit = true;
      } else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) {
        exit = true;
        slippage = 1200;
      } else if (age >= HARD_HOLD_SLOTS) {
        exit = true;
      } else if (age >= TIME_STOP_SLOTS && ratio < 1.03) {
        exit = true;
      } else if (ratio < 1 && slot - (lastTradeSlot.get(mint) ?? slot) >= DEAD_SLOTS) {
        exit = true;
        slippage = 1500;
      }
      if (exit && orders.length < 16) {
        h.sellSent = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: slippage,
          client_id: `s${++seq}`,
        });
      }
    }

    const committed = state.committedPositionCount();
    const freeCash = state.freeCashLamports();

    // --- qualification sleeve: cheapest liquid round trips first ---
    if (qualDoneCount() + qualInFlight() < QUAL_TARGET && qualInFlight() < QUAL_MAX_CONCURRENT) {
      const candidates: { mint: string; real: number }[] = [];
      for (const mint of tradedNow) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((buyFilled.get(mint) ?? 0n) >= 10_000_000n) continue; // already counted / in progress
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const real = Number(c.real_quote_reserves);
        if (real < QUAL_MIN_REAL) continue;
        candidates.push({ mint, real });
      }
      candidates.sort((a, b) => b.real - a.real);
      for (const cand of candidates) {
        if (qualDoneCount() + qualInFlight() >= QUAL_TARGET) break;
        if (qualInFlight() >= QUAL_MAX_CONCURRENT) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= 5) break;
        if (freeCash < QUAL_TICKET + 1_000_000n) break;
        const id = `q${++seq}`;
        orderKind.set(id, 'qual');
        held.set(cand.mint, { kind: 'qual', decidedSlot: slot, peakRatio: 1, sellSent: false });
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: QUAL_TICKET,
          max_slippage_bps: 300,
          client_id: id,
        });
      }
    }

    // --- main sleeve: one best signal per batch ---
    if (
      mainInFlight(state) < MAIN_MAX_CONCURRENT &&
      committed + orders.filter((o) => o.side === 'buy').length < 5 &&
      equity(state) > EQUITY_FLOOR
    ) {
      let best: { mint: string; score: number; ticket: bigint } | null = null;
      for (const mint of tradedNow) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete || c.created_slot === null) continue;
        if (slot - c.created_slot < MIN_AGE_SLOTS) continue;
        const real = Number(c.real_quote_reserves);
        if (real < MAIN_MIN_REAL || real > MAIN_MAX_REAL) continue;
        const arr = ticks.get(mint);
        if (!arr) continue;
        const win = arr.filter((t) => t.slot >= slot - TRAIL_SLOTS);
        if (win.length < MIN_TRAIL_TRADES) continue;
        let buy = 0;
        let sell = 0;
        const buyers = new Set<string>();
        for (const t of win) {
          buy += t.buySol;
          sell += t.sellSol;
          if (t.buySol > 0) buyers.add(t.user);
        }
        if (buy < MIN_TRAIL_BUY_SOL || buyers.size < MIN_BUYERS) continue;
        const share = buy / (buy + sell + 1e-9);
        if (share < MIN_BUY_SHARE) continue;
        const rise = win[win.length - 1].price / win[0].price - 1;
        if (rise < 0 || rise > MAX_TRAIL_RISE) continue;
        const ticket = BigInt(Math.floor(Math.min(MAIN_TICKET_CAP, real * 0.009)));
        if (ticket < 100_000_000n) continue;
        const score = share * Math.log1p(buy) * Math.min(2, real / (20 * SOL));
        if (!best || score > best.score) best = { mint, score, ticket };
      }
      if (best && freeCash > best.ticket + 1_000_000n) {
        const id = `m${++seq}`;
        orderKind.set(id, 'main');
        held.set(best.mint, { kind: 'main', decidedSlot: slot, peakRatio: 1, sellSent: false });
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: best.ticket,
          max_slippage_bps: 400,
          client_id: id,
        });
      }
    }

    return orders.slice(0, 16);
  },
});
