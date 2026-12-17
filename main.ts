// Quiet Ferry: a selective, small-ticket paper trader for pump.fun bonding curves.
//
// Design notes (from the shape of this market, not from any single window):
//  - Generic momentum buying is a trap here: after a burst of small buys on a mature
//    curve the median coin keeps bleeding, and round-trip fees (~1.25% a side) finish
//    the job. The one flow event that reliably continues is a single large buy into a
//    young, still-small curve: somebody committing real size at launch tends to be
//    followed, while the same buy into a mature curve is usually exit liquidity.
//  - But execution eats the follow-through: 2-slot latency into a launch frenzy and
//    adverse selection from any slippage guard turn churn versions of that idea
//    negative. So the main sleeve spends a small capped budget (eight tickets) on
//    convex bets following whale buys (>= 3 SOL) into young curves: downside capped
//    at the ticket, upside left open behind a wide trailing exit, no tight stop to
//    shake the position out before the tail can arrive.
//  - The 20-coin / 0.01 SOL round-trip guardrail is handled by a separate qualification
//    sleeve: tiny 0.012 SOL round trips on the most liquid curves available, sold as
//    soon as the buy fill is known. It never blocks more than two of five slots.
//  - Everything is deterministic: decisions depend only on batch contents and slots.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- qualification sleeve ----
const QUAL_TARGET = 20; // distinct coins with a >=0.01 SOL round trip
const QUAL_TICKET = 12_000_000n; // 0.012 SOL, just over the guardrail minimum
const QUAL_MIN_REAL = 3 * SOL; // cap is 1% of real reserve, so 0.012 needs >=1.2 SOL
const QUAL_MAX_CONCURRENT = 2;

// ---- main sleeve: convex lottery tickets on young whale buys ----
// This market is negative-sum after fees for any churn strategy: momentum,
// dip-buying and launch-chasing with tight stops all bleed. What survives is
// convexity: a small fixed ticket following committed size into a young curve,
// downside capped at the ticket, upside left open behind a wide trailing exit.
// A hard equity floor caps the total lottery budget.
const MAIN_MAX_CONCURRENT = 3;
const WHALE_MIN_SOL = 3; // single buy that counts as committed size
const MAX_AGE_SLOTS = 300; // launch window only (~2 minutes)
const MIN_REAL = 4 * SOL;
const MAX_REAL = 12 * SOL;
const MAX_TRAIL_RISE = 0.2;
const LONG_WINDOW = 60;
const POSITION_CAP = 0.05 * SOL; // one small ticket per position
const MAX_MAIN_TICKETS = 8; // total lottery budget across the whole window
const TOPUP_EVERY_SLOTS = 15;
const TOPUP_WINDOW_SLOTS = 0; // one ticket per position
const STOP_RATIO = 0.45; // only abandon a coin that has truly collapsed
const TRAIL_ARM = 1.5; // trailing exit arms after +50%
const TRAIL_GIVEBACK = 0.6; // ...and exits 40% below the peak mark
const TAKE_PROFIT = 100; // no fixed cap; the trailing exit handles winners
const TIME_STOP_SLOTS = 6000; // ~40 minutes, then recycle the slot
const HARD_HOLD_SLOTS = 12000;
const DEAD_SLOTS = 1500; // no trades at all while underwater: leave
const MINT_COOLDOWN = 100000; // one ticket per coin, ever
const EQUITY_FLOOR = 9.55 * SOL; // lottery budget: stop opening below this

interface Tick {
  slot: number;
  price: number; // lamports per token base unit
  buySol: number;
  sellSol: number;
}

interface Held {
  kind: 'qual' | 'main';
  decidedSlot: number;
  peakRatio: number;
  sellSent: boolean;
  lastTopupSlot: number;
}

const ticks = new Map<string, Tick[]>();
const lastTradeSlot = new Map<string, number>();
const held = new Map<string, Held>();
const orderKind = new Map<string, 'qual' | 'main'>();
const buyFilled = new Map<string, bigint>();
const sellFilled = new Set<string>();
const cooldownUntil = new Map<string, number>();
let seq = 0;
let mainTicketsOpened = 0;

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

function countKind(kind: 'qual' | 'main', state: BotState): number {
  let n = 0;
  for (const h of held.values()) if (h.kind === kind) n++;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && orderKind.get(p.order.client_id) === kind && !held.has(p.order.mint)) n++;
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
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // --- fold fills into our bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy' && orderKind.get(f.client_id) === 'main' && mainTicketsOpened > 0) {
          mainTicketsOpened--; // a refused ticket does not spend the budget
        }
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (h) h.sellSent = false; // rejected/failed sell: retry next batch
        }
        continue;
      }
      if (f.side === 'buy') {
        buyFilled.set(f.mint, (buyFilled.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            kind: orderKind.get(f.client_id) ?? 'main',
            decidedSlot: f.decided_slot,
            peakRatio: 1,
            sellSent: false,
            lastTopupSlot: f.decided_slot,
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
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    // --- record this batch's trades; note whale buys for entry ---
    const tradedNow = new Set<string>();
    const whaleBuys = new Map<string, number>(); // mint -> largest single buy (SOL)
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedNow.add(e.mint);
      lastTradeSlot.set(e.mint, e.slot);
      const q = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy && q >= WHALE_MIN_SOL) {
        whaleBuys.set(e.mint, Math.max(whaleBuys.get(e.mint) ?? 0, q));
      }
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
      });
      while (arr.length > 0 && arr[0].slot < slot - (LONG_WINDOW + 400)) arr.shift();
    }

    // --- exits and top-ups on held positions ---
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
      } else if (age >= TIME_STOP_SLOTS && h.peakRatio < TRAIL_ARM) {
        exit = true;
      } else if (ratio < 1 && slot - (lastTradeSlot.get(mint) ?? slot) >= DEAD_SLOTS) {
        exit = true;
        slippage = 1500;
      }
      if (exit) {
        if (orders.length < 16) {
          h.sellSent = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: slippage,
            client_id: `s${++seq}`,
          });
        }
        continue;
      }
      // staged build: top up a fresh main position while price holds and the
      // curve is still young, respecting the 1%-of-real cap each batch
      if (
        h.kind === 'main' &&
        age <= TOPUP_WINDOW_SLOTS &&
        slot - h.lastTopupSlot >= TOPUP_EVERY_SLOTS &&
        ratio >= 0.97 &&
        Number(pos.cost_lamports) < POSITION_CAP
      ) {
        const cap = state.maxBuyLamports(mint);
        const room = BigInt(Math.floor(POSITION_CAP)) - pos.cost_lamports;
        const ticket = cap * 95n / 100n < room ? cap * 95n / 100n : room;
        if (ticket >= 10_000_000n && state.freeCashLamports() > ticket + 1_000_000n && orders.length < 16) {
          const id = `t${++seq}`;
          orderKind.set(id, 'main');
          h.lastTopupSlot = slot;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: ticket,
            max_slippage_bps: 800,
            client_id: id,
          });
        }
      }
    }

    const buysSent = () => orders.filter((o) => o.side === 'buy').length;
    const committed = state.committedPositionCount();

    // --- qualification sleeve: cheapest liquid round trips first ---
    if (qualDoneCount() + countKind('qual', state) < QUAL_TARGET && countKind('qual', state) < QUAL_MAX_CONCURRENT) {
      const candidates: { mint: string; real: number }[] = [];
      for (const mint of tradedNow) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((buyFilled.get(mint) ?? 0n) >= 10_000_000n) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const real = Number(c.real_quote_reserves);
        if (real < QUAL_MIN_REAL) continue;
        candidates.push({ mint, real });
      }
      candidates.sort((a, b) => b.real - a.real);
      for (const cand of candidates) {
        if (qualDoneCount() + countKind('qual', state) >= QUAL_TARGET) break;
        if (countKind('qual', state) >= QUAL_MAX_CONCURRENT) break;
        if (committed + buysSent() >= 5) break;
        if (state.freeCashLamports() < QUAL_TICKET + 1_000_000n) break;
        const id = `q${++seq}`;
        orderKind.set(id, 'qual');
        held.set(cand.mint, { kind: 'qual', decidedSlot: slot, peakRatio: 1, sellSent: false, lastTopupSlot: slot });
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: QUAL_TICKET,
          max_slippage_bps: 300,
          client_id: id,
        });
      }
    }

    // --- main sleeve: largest whale buy on a young curve this batch ---
    if (mainTicketsOpened < MAX_MAIN_TICKETS && countKind('main', state) < MAIN_MAX_CONCURRENT && committed + buysSent() < 5 && equity(state) > EQUITY_FLOOR) {
      let best: { mint: string; score: number; ticket: bigint } | null = null;
      for (const [mint, whale] of whaleBuys) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete || c.created_slot === null) continue;
        if (slot - c.created_slot > MAX_AGE_SLOTS) continue;
        const real = Number(c.real_quote_reserves);
        if (real < MIN_REAL || real > MAX_REAL) continue;
        const arr = ticks.get(mint);
        if (arr && arr.length > 1) {
          const win = arr.filter((t) => t.slot >= slot - LONG_WINDOW);
          if (win.length > 1 && win[win.length - 1].price / win[0].price - 1 > MAX_TRAIL_RISE) continue;
        }
        const cap = state.maxBuyLamports(mint);
        const capTicket = cap * 95n / 100n;
        const ticket = capTicket < BigInt(Math.floor(POSITION_CAP)) ? capTicket : BigInt(Math.floor(POSITION_CAP));
        if (ticket < 15_000_000n) continue;
        if (!best || whale > best.score) best = { mint, score: whale, ticket };
      }
      if (best && state.freeCashLamports() > best.ticket + 1_000_000n) {
        const id = `m${++seq}`;
        mainTicketsOpened++;
        orderKind.set(id, 'main');
        held.set(best.mint, { kind: 'main', decidedSlot: slot, peakRatio: 1, sellSent: false, lastTopupSlot: slot });
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: best.ticket,
          max_slippage_bps: 1500,
          client_id: id,
        });
      }
    }

    return orders.slice(0, 16);
  },
});
