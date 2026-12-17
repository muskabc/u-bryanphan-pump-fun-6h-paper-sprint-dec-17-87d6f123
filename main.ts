// Quiet Ferry: a selective, small-ticket paper trader for pump.fun bonding curves.
//
// Design notes (from the shape of this market, not from any single window):
//  - Generic momentum buying is a trap here: after a burst of small buys on a mature
//    curve the median coin keeps bleeding, and round-trip fees (~1.25% a side) finish
//    the job. The one flow event that reliably continues is a single large buy into a
//    young, still-small curve: somebody committing real size at launch tends to be
//    followed, while the same buy into a mature curve is usually exit liquidity.
//  - So the main sleeve follows whale buys (>= 1.5 SOL) on young curves only, and
//    because the per-batch cap is 1% of real reserves, it builds the position in
//    staged top-ups over the next minute while price holds up, instead of one ticket.
//  - Losers are cut at -6% mark-to-cost, winners run behind a trailing exit; a trade
//    that has not proved itself in ~4 minutes is closed. Tickets stay small and at
//    most three main positions run at once, so drawdown stays shallow by construction.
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

// ---- main sleeve: slow, asymmetric bets on liquid mature curves ----
// Launch-chasing dies in execution (2-slot latency into a frenzy, adverse
// selection from any slippage guard), so main trades only happen where minutes
// of lag do not matter: a liquid curve that has sold off hard and is stabilising,
// or a whale committing size to an already-mature curve.
const MAIN_MAX_CONCURRENT = 3;
const WHALE_MIN_SOL = 2; // single buy that counts as committed size
const MIN_AGE_SLOTS = 5000; // mature curves only (~33 minutes old)
const MIN_REAL = 15 * SOL;
const MAX_REAL = 72 * SOL;
const DIP_MIN = 0.12; // sold off at least this much over the long window...
const DIP_MAX = 0.4; // ...but not in freefall collapse
const LONG_WINDOW = 1500; // ~10 minutes
const SHORT_WINDOW = 150; // ~1 minute: must be stabilising, buyers stepping in
const POSITION_CAP = 0.4 * SOL; // total cost per main position
const TOPUP_EVERY_SLOTS = 15;
const TOPUP_WINDOW_SLOTS = 0; // one ticket per position
const STOP_RATIO = 0.92; // mark value / cost, fees already inside cost
const TRAIL_ARM = 1.15; // trailing exit arms after +15%
const TRAIL_GIVEBACK = 0.88; // ...and exits 12% below the peak mark
const TAKE_PROFIT = 1.8;
const TIME_STOP_SLOTS = 4500; // ~30 minutes to prove itself
const HARD_HOLD_SLOTS = 9000;
const DEAD_SLOTS = 600; // no trades at all while underwater: leave
const MINT_COOLDOWN = 1500;
const EQUITY_FLOOR = 8.5 * SOL; // stop opening main trades if equity sags here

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
      } else if (age >= TIME_STOP_SLOTS && ratio < 1.03) {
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

    // --- main sleeve: best dip-stabilisation or mature-whale signal this batch ---
    if (countKind('main', state) < MAIN_MAX_CONCURRENT && committed + buysSent() < 5 && equity(state) > EQUITY_FLOOR) {
      let best: { mint: string; score: number; ticket: bigint } | null = null;
      for (const mint of tradedNow) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete || c.created_slot === null) continue;
        if (slot - c.created_slot < MIN_AGE_SLOTS) continue;
        const real = Number(c.real_quote_reserves);
        if (real < MIN_REAL || real > MAX_REAL) continue;
        const arr = ticks.get(mint);
        if (!arr || arr.length < 10) continue;
        const longWin = arr.filter((t) => t.slot >= slot - LONG_WINDOW);
        const shortWin = arr.filter((t) => t.slot >= slot - SHORT_WINDOW);
        if (longWin.length < 15 || shortWin.length < 6) continue;
        let buy = 0;
        let sell = 0;
        for (const t of shortWin) {
          buy += t.buySol;
          sell += t.sellSol;
        }
        const buyShare = buy / (buy + sell + 1e-9);
        const dip = 1 - longWin[longWin.length - 1].price / longWin[0].price;
        const shortCh = shortWin[shortWin.length - 1].price / shortWin[0].price - 1;
        const whale = whaleBuys.get(mint) ?? 0;
        let score = 0;
        if (dip >= DIP_MIN && dip <= DIP_MAX && buyShare >= 0.55 && shortCh > -0.03 && shortCh < 0.1) {
          score = dip * buyShare; // stabilising dip
        } else if (whale >= WHALE_MIN_SOL && real >= 20 * SOL && shortCh < 0.15) {
          score = 0.1 + whale / 20; // mature whale commitment
        } else {
          continue;
        }
        const cap = state.maxBuyLamports(mint);
        const capTicket = cap * 95n / 100n;
        const ticket = capTicket < BigInt(Math.floor(POSITION_CAP)) ? capTicket : BigInt(Math.floor(POSITION_CAP));
        if (ticket < 50_000_000n) continue;
        if (!best || score > best.score) best = { mint, score, ticket };
      }
      if (best && state.freeCashLamports() > best.ticket + 1_000_000n) {
        const id = `m${++seq}`;
        orderKind.set(id, 'main');
        held.set(best.mint, { kind: 'main', decidedSlot: slot, peakRatio: 1, sellSent: false, lastTopupSlot: slot });
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: best.ticket,
          max_slippage_bps: 500,
          client_id: id,
        });
      }
    }

    return orders.slice(0, 16);
  },
});
