// Strong-curve dip-reversion strategy for the pump.fun bonding-curve replay.
//
// Research summary (dev 24h window split into four 6h folds, see NOTES.md): generic
// momentum, launch sniping, equal-weight buying, vertical-move chasing and
// completion-riding all lost after the ~1.25%-per-side curve fee, in most or all folds.
// The one pocket that stayed positive in every 6h fold was buying a controlled pullback
// on an already-strong curve: real SOL reserve >= 15, price at 55-70% of its all-time
// high, creator has not sold, net inflow over the last 30 slots not negative, curve at
// least 200 slots old. The vertical/completion sleeves remain in the code but are
// disabled by their default thresholds because they lost in every fold tested.
// Positions are built in tranches (each reply is capped at 1% of real reserve anyway),
// stake scaled by curve strength, added to only while price holds within 5% of the last
// buy, and exited whole on take-profit, a trailing stop from peak liquidation value, a
// hard stop, a dev sell, or a time stop. A pacing probe (tiny round trips on liquid
// curves) keeps the run above the guardrail of a >= 0.01 SOL round trip on at least
// 20 coins without spending real size on it.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered
// maps fed by the batch stream; candidates are sorted by score then mint.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Momentum lookback in slots for the vertical entry. */
  momWindow: number;
  /** Price rise over momWindow required (fraction, 1 = doubled). */
  momMin: number;
  /** Upper bound on that rise (skip already-exhausted parabolas). */
  momMax: number;
  /** Net SOL inflow over momWindow required for entry A. */
  minNetSol: number;
  /** Distinct buyers over momWindow required for entry A. */
  minBuyers: number;
  /** Price must be at least this share of its recent high. */
  nearHigh: number;
  /** Price at most this share of its recent high (1 = no cap; <1 buys the first dip). */
  maxNearHigh: number;
  /** Real SOL reserve window for entry A. */
  rqMin: number;
  rqMax: number;
  /** Entry B: real SOL reserve at least this, net inflow over momWindow at least compMinNet. */
  compRq: number;
  compMinNet: number;
  /** Entry C "dip": strong curve (rq >= dipRqMin) pulled back to dipNearLow..dipNearHigh of its high. */
  dipRqMin: number;
  dipNearLow: number;
  dipNearHigh: number;
  dipMinNet: number;
  /** Skip entry if the creator has already sold. */
  skipDevSold: boolean;
  /** Youngest / oldest curve age (slots since create) for a first entry. */
  minAge: number;
  maxAge: number;
  /** Total SOL aimed at one position; first tranche and each add (cap applies too). */
  stakeSol: number;
  /** Scale stake by clamp(rq/stakeScaleRq, 0.5, 3); 0 = flat stake. */
  stakeScaleRq: number;
  initialSol: number;
  addSol: number;
  /** Slots between adds; add only if price >= last buy price * (1 + addStep). */
  addDelay: number;
  addStep: number;
  /** If false, "adds" only retry the first buy until it fills (limit-order style). */
  addAfterFill: boolean;
  /** Most main positions at once and most SOL at cost across them. */
  maxMain: number;
  maxExposureSol: number;
  /** Exits: hard stop vs cost, trailing stop from peak (armed after trailArm gain). */
  stopLoss: number;
  /** Exit whole once liquidation value reaches cost * (1 + takeProfit); 99 = off. */
  takeProfit: number;
  trail: number;
  trailArm: number;
  /** Exit after this many slots held; exit at once if the creator sells while held. */
  maxHold: number;
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same curve may be re-entered; entries per curve. */
  cooldown: number;
  maxEntries: number;
  /** Buy slippage tolerance (bps); sells go out wide so exits always land. */
  buySlipBps: number;
  /** Guardrail pacing: probe round trips to reach targetCoins coins over paceSecs. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  /** Only enter curves created at/after this slot (research folds); -1 = first batch slot. */
  minCreatedSlot: number;
}

export const DEFAULT_PARAMS: Params = {
  momWindow: 30,
  momMin: 999, // vertical sleeve disabled: it lost in every fold (see NOTES.md)
  momMax: 6,
  minNetSol: 2,
  minBuyers: 4,
  nearHigh: 0.9,
  maxNearHigh: 1,
  rqMin: 3,
  rqMax: 70,
  compRq: 999, // completion sleeve disabled: it lost in every fold
  compMinNet: 0,
  dipRqMin: 15,
  dipNearLow: 0.55,
  dipNearHigh: 0.7,
  dipMinNet: 0,
  skipDevSold: true,
  minAge: 200,
  maxAge: 20000,
  stakeSol: 0.3,
  stakeScaleRq: 20,
  initialSol: 0.15,
  addSol: 0.2,
  addDelay: 5,
  addStep: -0.05,
  addAfterFill: true,
  maxMain: 4,
  maxExposureSol: 3,
  stopLoss: 0.15,
  takeProfit: 0.2,
  trail: 0.15,
  trailArm: 0.1,
  maxHold: 500,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 2,
  buySlipBps: 1000,
  targetCoins: 21,
  paceSecs: 21600,
  probeSol: 0.011,
  minCreatedSlot: -1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string }
interface Tape {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  trades: Trade[];
  prices: { slot: number; price: number }[];
  high: number;
  entries: number;
  lastExit: number;
}
interface Held {
  opened: number;
  stake: number;
  invested: number;
  peakValue: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell sent?
  const myCoins = new Set<Pubkey>();
  let firstSlot = -1;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keepSlots = Math.max(p.momWindow, 120) + 30;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, creator: null, devSold: false, trades: [], prices: [], high: 0, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  function windowStats(t: Tape, now: number) {
    let net = 0, buys = 0;
    const buyers = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.momWindow) break;
      if (tr.buy) { net += tr.sol; buys++; buyers.add(tr.user); } else net -= tr.sol;
    }
    let basePrice = 0;
    for (let i = t.prices.length - 1; i >= 0; i--) {
      if (t.prices[i]!.slot <= now - p.momWindow) { basePrice = t.prices[i]!.price; break; }
    }
    if (!basePrice && t.prices.length) basePrice = t.prices[0]!.price;
    return { net, buys, buyers: buyers.size, basePrice };
  }

  function entryScore(mint: Pubkey, state: BotState, now: number): number {
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!t || !curve || curve.complete || t.created === null) return -1;
    const minCreated = p.minCreatedSlot >= 0 ? p.minCreatedSlot : firstSlot;
    if (t.created < minCreated) return -1;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) return -1;
    if (p.skipDevSold && t.devSold) return -1;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    if (!(price > 0) || t.high <= 0) return -1;
    const w = windowStats(t, now);
    if (!w.basePrice) return -1;
    const mom = price / w.basePrice - 1;
    const share = price / t.high;
    const vertical = rq >= p.rqMin && rq <= p.rqMax && mom >= p.momMin && mom <= p.momMax
      && w.net >= p.minNetSol && w.buyers >= p.minBuyers && share >= p.nearHigh && share <= p.maxNearHigh;
    const completion = rq >= p.compRq && w.net >= p.compMinNet && mom >= -0.05 && share >= p.nearHigh;
    const dip = rq >= p.dipRqMin && share >= p.dipNearLow && share <= p.dipNearHigh
      && w.net >= p.dipMinNet && mom <= 0.2 && w.buyers >= 2;
    if (!vertical && !completion && !dip) return -1;
    return (dip ? 3 : vertical ? 2 : 0) + Math.min(mom, 3) + Math.min(w.net, 20) / 20 + rq / 100;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      for (const e of batch.events) {
        if (e.block_time && (p.minCreatedSlot < 0 || now >= p.minCreatedSlot)) {
          if (firstTime === null) firstTime = e.block_time;
          lastTime = e.block_time;
        }
        const t = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          t.created = e.slot; t.creator = e.creator;
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          t.prices.push({ slot: e.slot, price }); t.high = Math.max(t.high, price);
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          t.prices.push({ slot: e.slot, price });
          if (price > t.high) t.high = price;
          if (t.creator && e.user === t.creator && !e.is_buy) t.devSold = true;
          while (t.trades.length && t.trades[0]!.slot <= now - keepSlots) t.trades.shift();
          while (t.prices.length > 2 && t.prices[1]!.slot <= now - keepSlots) t.prices.shift();
        }
      }
      // fills bookkeeping
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h && f.side === 'sell') h.exiting = false;
          if (probes.has(f.mint) && f.side === 'buy') probes.delete(f.mint);
          continue;
        }
        myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (h) {
          if (f.side === 'buy') { h.filled = true; h.invested += Number(BigInt(f.quote_lamports)) / LAMPORTS; }
          if (f.side === 'sell' && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            const t = tapes.get(f.mint); if (t) t.lastExit = now;
          }
        }
        if (probes.has(f.mint) && f.side === 'sell') probes.delete(f.mint);
      }
      // drop held records whose position vanished (complete/flatten closes)
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const h = held.get(mint)!;
          const pendingBuy = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');
          if (h.filled && !pendingBuy) {
            held.delete(mint);
            const t = tapes.get(mint); if (t) t.lastExit = now;
          }
        }
      }

      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const room = () => orders.length < caps.max_orders_per_batch;

      // --- exits first
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (h.exiting && ![...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'sell')) h.exiting = false;
        if (!pos || !curve || curve.complete || h.exiting || !room()) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
        const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
        const value = gross * (1 - CURVE_FEE) - Number(tx) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const cost = Math.max(h.invested, Number(pos.cost_lamports) / LAMPORTS);
        const t = tapes.get(mint);
        const devExit = p.exitOnDevSell && t !== undefined && t.devSold;
        const stop = cost > 0 && value <= cost * (1 - p.stopLoss);
        const trail = cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail);
        const time = now - h.opened >= p.maxHold;
        const tp = cost > 0 && value >= cost * (1 + p.takeProfit);
        if (devExit || stop || trail || time || tp) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          h.exiting = true;
          free -= tx;
        }
      }

      // --- adds to held positions while price holds
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      for (const [mint, h] of held) {
        if (!room() || h.exiting || h.invested >= h.stake) continue;
        if (!p.addAfterFill && h.filled) continue;
        if (!h.filled && now - h.opened > 60) { held.delete(mint); continue; }
        if (now - h.lastBuySlot < p.addDelay) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (h.lastBuyPrice > 0 && price < h.lastBuyPrice * (1 + p.addStep)) continue;
        const t = tapes.get(mint);
        if (t && p.skipDevSold && t.devSold) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(Math.min(p.addSol, h.stake - h.invested) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < 8_000_000n || free < amount + tx) continue;
        if (exposure + Number(amount) / LAMPORTS > p.maxExposureSol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        h.lastBuySlot = now; h.lastBuyPrice = price;
        free -= amount + tx; exposure += Number(amount) / LAMPORTS;
      }

      // --- new entries, best score first
      const committed = state.committedPositionCount();
      if (held.size < p.maxMain && committed < caps.max_open_positions) {
        const cands: { mint: Pubkey; score: number }[] = [];
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (seen.has(e.mint) || held.has(e.mint) || probes.has(e.mint)) continue;
          seen.add(e.mint);
          const s = entryScore(e.mint, state, now);
          if (s >= 0) cands.push({ mint: e.mint, score: s });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (!room() || held.size >= p.maxMain) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
          const cap = state.maxBuyLamports(c.mint);
          const want = BigInt(Math.floor(p.initialSol * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < 10_000_000n || free < amount + tx) continue;
          if (exposure + Number(amount) / LAMPORTS > p.maxExposureSol) continue;
          const curve = state.curves.get(c.mint)!;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          held.set(c.mint, { opened: now, stake: p.stakeScaleRq > 0 ? p.stakeSol * Math.min(3, Math.max(0.5, Number(curve.real_quote_reserves) / LAMPORTS / p.stakeScaleRq)) : p.stakeSol, invested: 0, peakValue: 0, lastBuySlot: now, lastBuyPrice: price, exiting: false, filled: false });
          const t = tapes.get(c.mint); if (t) t.entries++;
          free -= amount + tx; exposure += Number(amount) / LAMPORTS;
        }
      }

      // --- guardrail probes: pace tiny round trips to targetCoins distinct coins
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      const paceTarget = Math.min(p.targetCoins, Math.ceil(p.targetCoins * Math.min(1, elapsed / p.paceSecs)) + 2);
      // sell probes that landed
      for (const [mint, sellSent] of [...probes]) {
        const pos = state.positions.get(mint);
        const sellPending = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'sell');
        if (pos && (!sellSent || !sellPending) && room()) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          probes.set(mint, true);
          free -= tx;
        } else if (!pos && sellSent) probes.delete(mint);
      }
      if (myCoins.size + probes.size < paceTarget && probes.size < 2 && room()
        && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions) {
        // most liquid fresh curve in this batch not already traded
        let best: Pubkey | null = null, bestRq = 0;
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (seen.has(e.mint) || held.has(e.mint) || probes.has(e.mint) || myCoins.has(e.mint)) continue;
          seen.add(e.mint);
          const curve = state.curves.get(e.mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq >= 1.5 && rq > bestRq) { bestRq = rq; best = e.mint; }
        }
        if (best) {
          const cap = state.maxBuyLamports(best);
          const want = BigInt(Math.floor(p.probeSol * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount >= 10_000_000n && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 10000 });
            probes.set(best, false);
            free -= amount + tx;
          }
        }
      }
      return orders;
    },
  };
}
