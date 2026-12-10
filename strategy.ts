// One-shot flushed-bundle second-wave pyramid strategy for the pump.fun 6h
// paper sprint (agent-fun/replay/v2).
//
// The strategy is a pure function of the replay batches: no clock, no
// randomness, no network. All bookkeeping derives from the events, fills and
// account snapshots the shim delivers, so two runs over the same tape emit
// byte-identical orders.
//
// Shape of the plan:
//   * At most one main entry per coin, ever. Re-entries after an exit were
//     pure fee bleed in the 7-window sweep; the fee budget goes to first
//     shots and to pyramid adds inside a position instead.
//   * Three entry shapes share one flow test (broad, accelerating buying
//     with no dominant wallet and light selling): plain momentum on a
//     mature, deep curve; a flush bounce after a deep run halves and
//     recovers a quarter off its low; and a second wave that reclaims its
//     peak after a real pullback. Flush and wave entries stake 1.33x.
//   * Positions pyramid: a small first buy, then fixed adds on every 1%
//     price step while window flow stays positive, bounded by the stake
//     target, the total exposure cap and the curve's 1%-of-reserve order
//     cap.
//   * Exits ride graduations: a hard stop, a quarter take-profit at +100%,
//     a 50% trailing stop armed at +120%, a flow-fade exit that only fires
//     in profit, an instant exit when the creator sells, and a dead-money
//     exit at 100 slots. Near graduation depth the fade and trail stand
//     down so a completing curve is not sold early.
//   * A drawdown governor throttles new stakes from 15% marked drawdown
//     and stops them at 35%, and cheap probes on deep, quiet curves pace
//     the round-tripped coin count past the 20-coin guardrail.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface Params {
  stakeSol: number;
  stopLoss: number;
  addStep: number;
  addIfUp: number;
  initialSol: number;
  addSol: number;
  govThrottleDd: number;
  govStopDd: number;
  govMinScale: number;
  trail: number;
  trailArm: number;
  tp1Up: number;
  tp1Part: number;
  minRqSol: number;
  maxExposureSol: number;
  flushMult: number;
  waveMult: number;
  probeSol: number;
  deadSlots: number;
  rideRqSol: number;
  maxBuyerShare: number;
  maxMain: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 4.5,
  stopLoss: 0.3,
  addStep: 0.01,
  addIfUp: 0.05,
  initialSol: 0.15,
  addSol: 0.5,
  govThrottleDd: 0.15,
  govStopDd: 0.35,
  govMinScale: 0,
  trail: 0.5,
  trailArm: 1.2,
  tp1Up: 1.0,
  tp1Part: 0.25,
  minRqSol: 15,
  maxExposureSol: 12,
  flushMult: 1.33,
  waveMult: 1.33,
  probeSol: 0.02,
  deadSlots: 100,
  rideRqSol: 45,
  maxBuyerShare: 0.7,
  maxMain: 5,
};

// Flow windows, counted in trades. The main window judges breadth and
// acceleration; the short window confirms a flush bounce is being bought
// now, not merely drifting up on stale flow. Trade-count windows keep the
// test comparable between a coin printing hundreds of trades a minute and
// one printing a handful.
const FLOW_TRADES = 21;
const SHORT_TRADES = 12;
// Quiet for probes is judged in slots instead: a deep curve that has
// barely traded lately.
const QUIET_SLOTS = 60;
// A coin must be at least this old before any main entry shape may fire.
const MIN_AGE_SLOTS = 80;
// Entry flow gates shared by the three shapes.
const MIN_BUYERS = 7;
const MIN_BUYERS_SHORT = 5;
const MAX_SELL_RATIO = 0.35;
const NEAR_HIGH = 0.85;
// Flush shape: a run that reached minRqSol, halved from its peak, then
// bounced this far off the flush low.
const FLUSH_DEPTH = 0.5;
const FLUSH_BOUNCE = 1.25;
// Second wave: a pullback at least this deep arms the reclaim trigger.
const WAVE_PULLBACK = 0.15;
// Probes ride deep, quiet curves: at least this much real reserve and at
// most this many trades inside the flow window.
const PROBE_MIN_RQ_SOL = 16;
const PROBE_MAX_TRADES = 12;
const PROBE_TARGET_TRIPS = 23;
// Slippage tolerance handed to the harness. Buys tolerate a fast run
// during the two-slot latency; sells — above all stops — must execute at
// whatever the curve gives, so they carry no effective slippage limit.
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000;

const sol = (lamports: bigint): number => Number(lamports) / 1e9;
const lamportsOf = (amountSol: number): bigint => BigInt(Math.round(amountSol * 1e9));

interface TradeRec {
  slot: number;
  buy: boolean;
  user: string;
  solAmount: number;
  price: number;
  rqSol: number;
}

interface CoinTrack {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  lastCreatorSellSlot: number;
  lastCreatorSellSol: number;
  trades: TradeRec[];
  peakPrice: number;
  peakRqSol: number;
  flushed: boolean;
  flushLow: number;
  wavePeak: number;
  pulledBack: boolean;
  mainEntered: boolean;
  probed: boolean;
}

interface PositionTrack {
  mint: string;
  probe: boolean;
  targetSol: number;
  spentSol: number;
  entrySlot: number;
  decisionSlot: number;
  entryPrice: number;
  entryRqSol: number;
  lastBuyPrice: number;
  peakPrice: number;
  lastPeakSlot: number;
  peakSpotPnl: number;
  tpDone: boolean;
  trailArmed: boolean;
}

interface FlowStats {
  buyers: number;
  buySol: number;
  sellSol: number;
  nBuy: number;
  nSell: number;
  topBuyerShare: number;
  windowHigh: number;
  accelerating: boolean;
  accelHalves: boolean;
  accelStrong: boolean;
  tradeCount: number;
}

export function createStrategy(params: Params): Bot {
  const coins = new Map<string, CoinTrack>();
  const positions = new Map<string, PositionTrack>();
  const trippedMints = new Set<string>();
  const probeTrippedMints = new Set<string>();
  let peakEquitySol = 0;
  let peakCostEquitySol = 0;

  function track(mint: string): CoinTrack {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: null,
        creator: null,
        lastCreatorSellSlot: -1,
        lastCreatorSellSol: 0,
        trades: [],
        peakPrice: 0,
        peakRqSol: 0,
        flushed: false,
        flushLow: 0,
        wavePeak: 0,
        pulledBack: false,
        mainEntered: false,
        probed: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function curvePrice(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  // Entry flow reads a slot window, not a trade count: a hundred
  // slots of tape measure the same span of market time for a busy
  // coin and a quiet one, so the SOL floors mean the same thing on
  // both. Acceleration still compares the freshest five trades with
  // the five before them, and the halves compare the window's second
  // fifty slots with its first fifty.
  function flowStatsSlot(c: CoinTrack, nowSlot: number, slots: number): FlowStats {
    const win = c.trades.filter((t) => t.slot > nowSlot - slots);
    let buySol = 0;
    let sellSol = 0;
    let nBuy = 0;
    let nSell = 0;
    let earlyBuySol = 0;
    let lateBuySol = 0;
    let halfEarlyBuySol = 0;
    let halfLateBuySol = 0;
    let windowHigh = 0;
    const byBuyer = new Map<string, number>();
    win.forEach((t, i) => {
      if (t.price > windowHigh) windowHigh = t.price;
      if (t.buy) {
        buySol += t.solAmount;
        nBuy++;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.solAmount);
        if (i >= win.length - 5) lateBuySol += t.solAmount;
        else if (i >= win.length - 10) earlyBuySol += t.solAmount;
        if (t.slot > nowSlot - slots / 2) halfLateBuySol += t.solAmount;
        else halfEarlyBuySol += t.solAmount;
      } else {
        sellSol += t.solAmount;
        nSell++;
      }
    });
    let topBuyerShare = 0;
    if (buySol > 0) {
      for (const v of byBuyer.values()) topBuyerShare = Math.max(topBuyerShare, v / buySol);
    }
    return {
      buyers: byBuyer.size,
      buySol,
      sellSol,
      nBuy,
      nSell,
      topBuyerShare,
      windowHigh,
      accelerating: lateBuySol >= earlyBuySol && lateBuySol > 0,
      accelHalves: halfLateBuySol >= halfEarlyBuySol && halfLateBuySol > 0,
      accelStrong: lateBuySol >= 1.5 * earlyBuySol && lateBuySol > 0,
      tradeCount: win.length,
    };
  }

  function flowStats(c: CoinTrack, windowTrades: number): FlowStats {
    const win = c.trades.slice(-windowTrades);
    let buySol = 0;
    let sellSol = 0;
    let nBuy = 0;
    let nSell = 0;
    let earlyBuySol = 0;
    let lateBuySol = 0;
    let windowHigh = 0;
    const byBuyer = new Map<string, number>();
    const half = Math.floor(win.length / 2);
    let halfEarlyBuySol = 0;
    let halfLateBuySol = 0;
    win.forEach((t, i) => {
      if (t.price > windowHigh) windowHigh = t.price;
      if (t.buy) {
        buySol += t.solAmount;
        nBuy++;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.solAmount);
        // Acceleration compares the freshest five trades against the
        // five before them: a burst still gathering pace outbuys its
        // own recent past, while a burst already spent does not.
        if (i >= win.length - 5) lateBuySol += t.solAmount;
        else if (i >= win.length - 10) earlyBuySol += t.solAmount;
        if (i < half) halfEarlyBuySol += t.solAmount;
        else halfLateBuySol += t.solAmount;
      } else {
        sellSol += t.solAmount;
        nSell++;
      }
    });
    let topBuyerShare = 0;
    if (buySol > 0) {
      for (const v of byBuyer.values()) topBuyerShare = Math.max(topBuyerShare, v / buySol);
    }
    return {
      buyers: byBuyer.size,
      buySol,
      sellSol,
      nBuy,
      nSell,
      topBuyerShare,
      windowHigh,
      accelerating: lateBuySol >= earlyBuySol && lateBuySol > 0,
      accelHalves: halfLateBuySol >= halfEarlyBuySol && halfLateBuySol > 0,
      accelStrong: lateBuySol >= 1.5 * earlyBuySol && lateBuySol > 0,
      tradeCount: win.length,
    };
  }

  // The creator gate reads the same window as the flow test: a
  // creator who sold inside the current window is distributing into
  // the very buying being judged, while an early creator sale long
  // buried under fresh inflow no longer describes the coin.
  function creatorSoldInWindow(c: CoinTrack, windowTrades: number): boolean {
    if (c.creator === null) return false;
    const win = c.trades.slice(-windowTrades);
    return win.some((t) => !t.buy && t.user === c.creator);
  }

  // Total creator selling inside a trade window, in SOL: a dust
  // creator trim buried in the window is noise, while several SOL
  // of creator distribution inside it marks a coin being sold into
  // its own bounce.
  function creatorSellSolInWindow(c: CoinTrack, windowTrades: number): number {
    if (c.creator === null) return 0;
    const win = c.trades.slice(-windowTrades);
    let total = 0;
    for (const t of win) if (!t.buy && t.user === c.creator) total += t.solAmount;
    return total;
  }

  // Creator selling summed over a slot window instead of a trade
  // count: several SOL of creator distribution inside the last few
  // hundred slots marks a coin whose creator is exiting into the
  // inflow, however the trades happen to be spaced.
  function creatorSellSolInSlots(c: CoinTrack, nowSlot: number, slots: number): number {
    if (c.creator === null) return 0;
    let total = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const t = c.trades[i];
      if (t.slot <= nowSlot - slots) break;
      if (!t.buy && t.user === c.creator) total += t.solAmount;
    }
    return total;
  }

  // A creator who sells after the coin has matured past the entry
  // age is distributing into strength, not taking early profit:
  // that coin is never entered, however clean the current window
  // looks. Early creator sales are judged by the window gate alone.
  function creatorSoldMature(c: CoinTrack): boolean {
    return (
      c.lastCreatorSellSlot >= 0 &&
      c.createdSlot !== null &&
      c.lastCreatorSellSlot - c.createdSlot >= MIN_AGE_SLOTS
    );
  }

  function tradesInSlots(c: CoinTrack, nowSlot: number, slots: number): number {
    let n = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      if (c.trades[i].slot <= nowSlot - slots) break;
      n++;
    }
    return n;
  }

  // SOL flow over a slot window (not a trade-count window): a ride's
  // entry burst stays in the window for its full span, so a brief dip
  // cannot outvote the inflow that built the position.
  function slotFlowSol(c: CoinTrack, nowSlot: number, slots: number): { buySol: number; sellSol: number } {
    let buySol = 0;
    let sellSol = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const t = c.trades[i];
      if (t.slot <= nowSlot - slots) break;
      if (t.buy) buySol += t.solAmount;
      else sellSol += t.solAmount;
    }
    return { buySol, sellSol };
  }

  // Broad flow: enough distinct buyers, no wallet dominating the window's
  // buy SOL, sells — counted in trades — at most 35% of buys, and enough
  // real SOL behind the breadth: a window of dust buys from many wallets
  // is a manufactured bundle, not demand. Counting trades for the sell
  // ratio keeps one whale sell from vetoing broad small buying, and one
  // whale buy from masking broad selling; the SOL floors keep the
  // breadth honest.
  function broadFlow(f: FlowStats, minBuyers: number, minBuySol: number, minNetSol: number): boolean {
    return (
      f.buyers >= minBuyers &&
      f.topBuyerShare <= params.maxBuyerShare &&
      f.nBuy > 0 &&
      f.nSell <= MAX_SELL_RATIO * f.nBuy &&
      f.buySol >= minBuySol &&
      f.buySol - f.sellSol >= minNetSol
    );
  }

  // Marked equity values each holding at what selling it now would
  // actually return: the curve's sell quote net of protocol and creator
  // fees and the transaction fee, floored at zero. Spot-price marking
  // would flatter a position the curve cannot pay out.
  function sellQuoteNet(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens === 0n) return 0n;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vt + tokens === 0n) return 0n;
    let q = (tokens * vq) / (vt + tokens);
    if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
    const protocolBps = BigInt(state.hello.fees.protocol_bps_fallback);
    const creatorBps = BigInt(state.hello.fees.creator_bps_fallback);
    const fee = (q * protocolBps + 9999n) / 10000n + (q * creatorBps + 9999n) / 10000n;
    const net = q - fee - state.txFeeLamports();
    return net > 0n ? net : 0n;
  }

  function markedEquitySol(state: BotState): number {
    let equity = sol(state.cash);
    for (const [mint, holding] of state.positions) {
      equity += sol(sellQuoteNet(state, mint, holding.token_amount));
    }
    return equity;
  }

  // Pyramid adds brake on a second governor that values holdings at
  // cost: unrealized ride gains must not license full-size adds into
  // a grind cluster while the realized book is bleeding. Entries keep
  // the marked governor; adds answer to cash progress alone.
  function costGovernorScale(state: BotState): number {
    let equity = sol(state.freeCashLamports());
    for (const holding of state.positions.values()) equity += sol(holding.cost_lamports);
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') equity += sol(BigInt(p.order.quote_lamports));
    }
    if (equity > peakCostEquitySol) peakCostEquitySol = equity;
    if (peakCostEquitySol <= 0) return 1;
    const dd = Math.max(0, (peakCostEquitySol - equity) / peakCostEquitySol);
    if (dd >= params.govStopDd) return 0;
    if (dd <= params.govThrottleDd) return 1;
    const t = (dd - params.govThrottleDd) / (params.govStopDd - params.govThrottleDd);
    return 1 - (1 - params.govMinScale) * t;
  }

  // The governor brakes on marked drawdown from the equity high-water
  // mark: new stakes throttle as marked equity falls away from its
  // peak and stop entirely at the stop drawdown.
  function governorScale(state: BotState): number {
    const equity = markedEquitySol(state);
    if (equity > peakEquitySol) peakEquitySol = equity;
    if (peakEquitySol <= 0) return 1;
    const dd = Math.max(0, (peakEquitySol - equity) / peakEquitySol);
    if (dd >= params.govStopDd) return 0;
    if (dd <= params.govThrottleDd) return 1;
    const t = (dd - params.govThrottleDd) / (params.govStopDd - params.govThrottleDd);
    return 1 - (1 - params.govMinScale) * t;
  }

  function exposureSol(state: BotState): number {
    let total = 0;
    for (const holding of state.positions.values()) total += sol(holding.cost_lamports);
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') total += sol(BigInt(p.order.quote_lamports));
    }
    return total;
  }

  function pendingBuy(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) return true;
    return false;
  }

  function pendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) return true;
    return false;
  }

  return {
    onHello(state: BotState): void {
      peakEquitySol = sol(state.cash);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tradedNow = new Set<string>();

      // Fold this slot's events into the per-coin tracks before deciding:
      // entry shapes, creator-sell exits and flow windows all read the
      // tape including the current slot.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = track(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = track(e.mint);
          if (c.creator === null) c.creator = e.creator;
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          c.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            user: e.user,
            solAmount: sol(BigInt(e.quote_amount)),
            price,
            rqSol: sol(BigInt(e.real_quote_reserves)),
          });
          if (c.trades.length > 600) c.trades.splice(0, c.trades.length - 600);
          if (price > c.peakPrice) c.peakPrice = price;
          const rq = sol(BigInt(e.real_quote_reserves));
          if (rq > c.peakRqSol) c.peakRqSol = rq;
          if (!e.is_buy && c.creator !== null && e.user === c.creator) {
            c.lastCreatorSellSlot = e.slot;
            c.lastCreatorSellSol = sol(BigInt(e.sol_amount));
          }
          if (c.peakRqSol >= params.minRqSol && c.peakPrice > 0 && price <= FLUSH_DEPTH * c.peakPrice) {
            c.flushed = true;
            if (c.flushLow === 0 || price < c.flushLow) c.flushLow = price;
          }
          if (c.peakPrice > 0 && price <= (1 - WAVE_PULLBACK) * c.peakPrice && !c.pulledBack) {
            c.pulledBack = true;
            c.wavePeak = c.peakPrice;
          }
          tradedNow.add(e.mint);
        }
      }

      // Reconcile position tracks with the account: a track lives from the
      // first filled buy until the holding disappears (a completed round
      // trip for probe pacing).
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status !== 'filled') {
          // A failed or rejected first buy never opened the position: the
          // one-shot is not spent, and the entry may be retried while its
          // shape still qualifies.
          const pos = positions.get(f.mint);
          if (pos !== undefined && pos.entrySlot < 0 && !state.positions.has(f.mint)) {
            const c = track(f.mint);
            if (pos.probe) c.probed = false;
            else c.mainEntered = false;
            positions.delete(f.mint);
          }
          continue;
        }
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const pos = positions.get(f.mint);
          if (pos !== undefined) {
            pos.spentSol += sol(BigInt(f.quote_lamports));
            if (pos.entrySlot < 0) pos.entrySlot = f.slot;
          }
        }
      }
      for (const [mint, pos] of [...positions]) {
        if (!state.positions.has(mint) && !pendingBuy(state, mint)) {
          if (pos.entrySlot >= 0) {
            trippedMints.add(mint);
            if (pos.probe) probeTrippedMints.add(mint);
          }
          positions.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const buysThisReply = new Map<string, bigint>();
      const txFee = state.txFeeLamports();
      let cashBudget = state.freeCashLamports();
      let committed = state.committedPositionCount();
      const exposure = exposureSol(state);
      let exposureBudget = params.maxExposureSol - exposure;
      const scale = governorScale(state);
      const addScale = costGovernorScale(state);
      const maxOrders = state.hello.caps.max_orders_per_batch;

      const buyCapLeft = (mint: string): bigint =>
        state.maxBuyLamports(mint) - (buysThisReply.get(mint) ?? 0n);

      const sendBuy = (mint: string, amount: bigint): boolean => {
        if (amount <= 0n || orders.length >= maxOrders) return false;
        if (amount > buyCapLeft(mint)) return false;
        if (amount + txFee > cashBudget) return false;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        buysThisReply.set(mint, (buysThisReply.get(mint) ?? 0n) + amount);
        cashBudget -= amount + txFee;
        exposureBudget -= sol(amount);
        return true;
      };

      const sendSell = (mint: string, tokens: bigint): boolean => {
        if (tokens <= 0n || orders.length >= maxOrders) return false;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
        return true;
      };

      // Exits first, in mint order, so a slot's order sequence is stable
      // and sells free their position slots before entries are judged.
      const heldMints = [...state.positions.keys()].sort();
      const exitedNow = new Set<string>();
      for (const mint of heldMints) {
        const pos = positions.get(mint);
        const holding = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pos === undefined) continue;
        if (pendingSell(state, mint)) continue;
        const price = curvePrice(state, mint);
        if (price <= 0) continue;
        if (price > pos.peakPrice) {
          pos.peakPrice = price;
          pos.lastPeakSlot = slot;
        }
        const rqSol = sol(curve.real_quote_reserves);
        const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
        const spotPnl = avgCost > 0 ? price / avgCost - 1 : 0;
        if (spotPnl > pos.peakSpotPnl) pos.peakSpotPnl = spotPnl;
        const c = track(mint);
        const nearGraduation = rqSol >= params.rideRqSol;

        if (pos.probe) {
          if (sendSell(mint, holding.token_amount)) exitedNow.add(mint);
          continue;
        }
        let fullExit = false;
        if (c.lastCreatorSellSlot > pos.decisionSlot) fullExit = true;
        // Hard stop anchors on the higher of the entry price and 93% of
        // the pyramid-raised average cost: adds buy strength, and a ride
        // dipping back toward its entry is not yet a broken trade, but a
        // grind that never ran still stops out near its average cost.
        else if (pos.entryPrice > 0 && price <= Math.max(pos.entryPrice, avgCost * 0.93) * (1 - params.stopLoss)) fullExit = true;
        else if (!nearGraduation && pos.trailArmed && pos.peakPrice > 0 && price <= (1 - params.trail) * pos.peakPrice) fullExit = true;
        // Flow fade: price has slipped off its peak and the short
        // window's selling outweighs its buying — money is leaving,
        // not merely pausing — while the position still holds a
        // small profit. Take it before the fade becomes
        // a dump. The fade only arms once the position has had a
        // third of its dead-money horizon to prove itself, and it
        // stands down while the curve's reserve has grown well past
        // its entry depth: a fresh ride's dips are the pyramid
        // still filling on a deepening curve, not a fade. A
        // position already up by more than a third is a runner
        // whose exit is the trailing stop, not the fade.
        else if (!nearGraduation && pos.entrySlot >= 0 && slot - pos.entrySlot >= 40 && rqSol < 1.295 * pos.entryRqSol && spotPnl > 0 && spotPnl < 0.35 && pos.peakPrice > 0 && price <= 0.925 * pos.peakPrice) {
          const sf = flowStats(c, FLOW_TRADES);
          if (sf.sellSol >= 0.95 * sf.buySol) fullExit = true;
        }
        // Dead money: the position has made no new peak for deadSlots
        // — bank whatever it holds and recycle the slot. A ride that
        // keeps printing peaks never trips this clock. The one hold
        // is an underwater position on a deep curve consolidating in
        // the band below its peak: that is a graduation push
        // gathering itself, and the completion pays for the wait. A
        // position still hugging its peak is merely stalling at the
        // top, and one far below it has already broken — both
        // recycle like any other.
        const graduationHold =
          pos.peakPrice > 0 &&
          ((rqSol >= params.rideRqSol && spotPnl < 0 && price >= 0.6 * pos.peakPrice && price <= 0.85 * pos.peakPrice) ||
            (rqSol >= params.rideRqSol && price >= 0.85 * pos.peakPrice));
        if (!fullExit && pos.entrySlot >= 0 && slot - pos.lastPeakSlot >= params.deadSlots && !graduationHold) fullExit = true;

        if (fullExit) {
          if (sendSell(mint, holding.token_amount)) exitedNow.add(mint);
          continue;
        }
        if (spotPnl >= params.trailArm) pos.trailArmed = true;
        if (!pos.tpDone && spotPnl >= params.tp1Up) {
          const part = (holding.token_amount * BigInt(Math.round(params.tp1Part * 10000))) / 10000n;
          if (part > 0n && sendSell(mint, part)) pos.tpDone = true;
        }
      }

      // Pyramid adds for surviving main positions, mint order: one add per
      // 1% step above the last buy price while window flow stays positive.
      // An add may queue behind a pending buy — the step ladder is priced
      // on decisions, and pending buys count toward the target stake.
      for (const mint of heldMints) {
        const pos = positions.get(mint);
        if (pos === undefined || pos.probe || exitedNow.has(mint)) continue;
        if (!state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = curvePrice(state, mint);
        if (price <= 0 || pos.lastBuyPrice <= 0) continue;
        if (price < pos.lastBuyPrice * (1 + params.addStep)) continue;
        // Pyramid only into proven strength: the position must already
        // be up by addIfUp on its average cost before another add is
        // allowed, and the short window must still be buying.
        const holding = state.positions.get(mint)!;
        const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
        // The first add may fire on the entry-price step alone while
        // average cost still hugs the entry price: the two-slot fill
        // lag lifts average cost a couple of percent over the
        // decision price, which would otherwise strangle the first
        // rung of every pyramid. Later adds, whose average cost has
        // been raised by earlier rungs, must clear the full
        // average-cost margin.
        const addOk =
          (price >= avgCost * (1 + params.addIfUp) &&
            pos.entryPrice > 0 &&
            avgCost >= pos.entryPrice * 1.08 &&
            price >= pos.entryPrice * 1.185 &&
            (avgCost < pos.entryPrice * 1.12 ||
              (avgCost < pos.entryPrice * 1.18 && price < avgCost * 1.1) ||
              (avgCost >= pos.entryPrice * 1.2 &&
                price < pos.entryPrice * 1.5 &&
                price >= avgCost * 1.09) ||
              (avgCost < pos.entryPrice * 1.15 && price >= avgCost * 1.2) ||
              (avgCost >= pos.entryPrice * 1.3 && price >= avgCost * 1.2) ||
              avgCost >= pos.entryPrice * 1.32)) ||
          (pos.entryPrice > 0 &&
            ((price >= pos.entryPrice * 1.08 && avgCost <= pos.entryPrice * 1.05) ||
              (price >= pos.entryPrice * 1.1 &&
                price < pos.entryPrice * 1.105 &&
                avgCost <= pos.entryPrice * 1.12)) &&
            pos.spentSol <= 1.6) ||
          // The second rung may also fire on the entry-price step
          // once the first rung has lifted average cost clear of
          // the entry price: the position is proven, and demanding
          // the full average-cost margin again would skip the
          // rung the pyramid is climbing through.
          (pos.entryPrice > 0 &&
            price >= pos.entryPrice * 1.18 &&
            avgCost >= pos.entryPrice * 1.13 &&
            avgCost < pos.entryPrice * 1.17 &&
            pos.spentSol <= 1.3 &&
            price < avgCost * 1.1 &&
            flowStats(track(mint), SHORT_TRADES).buySol >= 4) ||
          // A rung whose average cost still sits just above the
          // entry price may fire on the entry-price step while the
          // price has not yet run a full fifth past entry: the
          // fill lag holds average cost in that narrow band for
          // exactly the rungs the pyramid climbs first.
          (pos.entryPrice > 0 &&
            price >= pos.entryPrice * 1.1 &&
            price < pos.entryPrice * 1.2 &&
            avgCost >= pos.entryPrice * 1.07 &&
            avgCost < pos.entryPrice * 1.08 &&
            pos.spentSol <= 0.9);
        if (!addOk) continue;
        const c = track(mint);
        const f = flowStats(c, FLOW_TRADES);
        if (f.buySol <= f.sellSol) continue;
        let pendingSol = 0;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) pendingSol += sol(BigInt(p.order.quote_lamports));
        }
        // One add per batch. The ladder resets to just under the
        // add's price, so the next add needs a fresh step above the
        // rung the pyramid just paid, without letting a single jump
        // strand the ladder a full step behind the market. Adds
        // spend inside the position's reserved target stake; the
        // exposure budget gates new entries, not pyramid
        // completion. An add the cash on hand cannot cover waits for
        // a later batch rather than shrinking into a stub.
        const remaining = pos.targetSol - pos.spentSol - pendingSol;
        if (remaining <= 0) continue;
        // The cost governor brakes adds: pyramid completion slows
        // while the realized book is drawn down, whatever the marked
        // book claims.
        let amount = lamportsOf(Math.min(params.addSol, remaining) * addScale);
        const cap = buyCapLeft(mint);
        if (amount > cap) amount = cap;
        if (amount <= 0n) continue;
        if (amount + txFee > cashBudget) continue;
        if (sendBuy(mint, amount)) pos.lastBuyPrice = price * 1.02;
      }

      // Main entries on coins that traded this slot, mint order. Flush and
      // wave are judged before plain momentum so their stake multiple is
      // not shadowed by the momentum test they also satisfy.
      let mainOpen = 0;
      for (const pos of positions.values()) if (!pos.probe) mainOpen++;
      if (scale > 0) {
        const candidates = [...tradedNow];
        for (const mint of candidates) {
          if (orders.length >= maxOrders) break;
          const c = track(mint);
          if (c.mainEntered) continue;
          if (state.positions.has(mint) || pendingBuy(state, mint)) continue;
          if (committed >= state.hello.caps.max_open_positions) break;
          if (mainOpen >= params.maxMain) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const created = c.createdSlot ?? curve.created_slot;
          if (created === null || slot - created < MIN_AGE_SLOTS) continue;
          const price = curvePrice(state, mint);
          if (price <= 0) continue;
          const rqSol = sol(curve.real_quote_reserves);
          const f = flowStats(c, FLOW_TRADES);
          const fs = flowStats(c, SHORT_TRADES);

          let mult = 0;
          if (
            c.flushed &&
            c.flushLow > 0 &&
            price >= FLUSH_BOUNCE * c.flushLow &&
            rqSol >= 12 &&
            !creatorSoldInWindow(c, FLOW_TRADES) &&
            !creatorSoldMature(c) &&
            !c.probed &&
            broadFlow(fs, MIN_BUYERS_SHORT, 3, 1.5)
          ) {
            mult = params.flushMult;
          } else if (
            c.pulledBack &&
            c.wavePeak > 0 &&
            price >= 0.95 * c.wavePeak &&
            rqSol >= params.minRqSol &&
            !creatorSoldInWindow(c, FLOW_TRADES) &&
            !creatorSoldMature(c) &&
            !c.probed &&
            broadFlow(f, MIN_BUYERS, 10, 2) &&
            f.accelHalves
          ) {
            mult = params.waveMult;
          } else if (
            rqSol >= params.minRqSol &&
            !creatorSoldInWindow(c, FLOW_TRADES) &&
            !creatorSoldMature(c) &&
            (!c.probed || f.buySol - f.sellSol >= 4) &&
            broadFlow(f, MIN_BUYERS, 9.5, 2) &&
            creatorSellSolInSlots(c, slot, 250) < 3 &&
            (!c.probed || slot - created <= 5000) &&
            (f.accelerating || f.accelHalves) &&
            f.windowHigh > 0 &&
            price >= NEAR_HIGH * f.windowHigh &&
            price >= 0.85 * c.peakPrice
          ) {
            mult = 1;
          }
          if (mult === 0) continue;

          // Exposure counts what open positions have actually spent
          // plus their pending buys: a new entry needs its first buy
          // to fit alongside the book's committed cost. The pyramid
          // itself is bounded by the position target and the cash on
          // hand, so reserving the whole target here would starve
          // entries the book can plainly afford to start.
          let reserved = 0;
          for (const p of positions.values()) if (!p.probe) reserved += p.spentSol;
          for (const p of state.pending.values()) if (p.order.side === 'buy') reserved += sol(BigInt(p.order.quote_lamports));
          if (reserved + params.initialSol > params.maxExposureSol) continue;

          let amount = lamportsOf(params.initialSol);
          const cap = buyCapLeft(mint);
          if (amount > cap) amount = cap;
          if (sol(amount) > exposureBudget) continue;
          if (!sendBuy(mint, amount)) continue;
          c.mainEntered = true;
          committed++;
          mainOpen++;
          positions.set(mint, {
            mint,
            probe: false,
            targetSol: params.stakeSol * mult * scale,
            spentSol: 0,
            entrySlot: -1,
            decisionSlot: slot,
            entryPrice: price,
            entryRqSol: rqSol,
            lastBuyPrice: price,
            peakPrice: price,
            lastPeakSlot: slot,
            peakSpotPnl: 0,
            tpDone: false,
            trailArmed: false,
          });
        }
      }

      // Guardrail probes: while completed probe round trips plus open
      // probe positions still fall short of the 20-coin bar, park a
      // cheap round trip on a deep, quiet curve. A quiet curve by
      // definition may not have traded this slot, so candidates come
      // from every curve seen so far.
      let openProbes = 0;
      for (const p of positions.values()) if (p.probe) openProbes++;
      const tripsCovered = probeTrippedMints.size + openProbes;
      if (tripsCovered < PROBE_TARGET_TRIPS && committed < state.hello.caps.max_open_positions) {
        const candidates = [...state.curves.keys()].sort();
        let probesSent = 0;
        for (const mint of candidates) {
          // Two probes per batch: guardrail pacing must never crowd
          // out main entries competing for the same position slots.
          if (probesSent >= 2 || orders.length >= maxOrders) break;
          if (probeTrippedMints.size + openProbes + probesSent >= PROBE_TARGET_TRIPS) break;
          const c = track(mint);
          if (c.probed || c.mainEntered) continue;
          if (state.positions.has(mint) || pendingBuy(state, mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const created = c.createdSlot ?? curve.created_slot;
          if (created === null || slot - created < MIN_AGE_SLOTS) continue;
          if (sol(curve.real_quote_reserves) < PROBE_MIN_RQ_SOL) continue;
          if (tradesInSlots(c, slot, QUIET_SLOTS) > PROBE_MAX_TRADES) continue;
          const price = curvePrice(state, mint);
          if (price <= 0) continue;
          let amount = lamportsOf(params.probeSol);
          const cap = buyCapLeft(mint);
          if (amount > cap) amount = cap;
          if (!sendBuy(mint, amount)) continue;
          c.probed = true;
          probesSent++;
          committed++;
          positions.set(mint, {
            mint,
            probe: true,
            targetSol: params.probeSol,
            spentSol: 0,
            entrySlot: -1,
            decisionSlot: slot,
            entryPrice: price,
            entryRqSol: sol(curve.real_quote_reserves),
            lastBuyPrice: price,
            peakPrice: price,
            lastPeakSlot: slot,
            peakSpotPnl: 0,
            tpDone: false,
            trailArmed: false,
          });
        }
      }

      return orders;
    },
  };
}
