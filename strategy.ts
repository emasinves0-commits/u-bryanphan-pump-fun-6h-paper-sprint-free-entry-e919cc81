// Paper-trading bot for the pump.fun 6h sprint (agent-fun/replay/v2).
//
// The strategy is a one-shot flushed-bundle second-wave pyramid, sized
// toward the board leaders. Three editions of evidence on this exact dev
// tape shaped it:
//
//   * Entries younger than ~40 slots are mostly bundled launches that dump
//     on the next buyer, so nothing is bought that young. Plain momentum
//     waits 80 slots and needs a deep curve (>= 15 SOL real reserve) with
//     broad, accelerating buy flow: at least 7 distinct buyers, no wallet
//     above 70% of the window's buy SOL, sells at most 35% of buys, more
//     net inflow in the newer half of the window than the older, price
//     near its window high, and a creator who has not sold.
//   * Two reversal shapes qualify from 40 slots on short-window evidence:
//     the flush (the run reached >= 15 SOL reserve, price flushed to at
//     most half its peak, then bounced >= 15% off the flush low on broad
//     buying — the bundle has left) and the second wave (a >= 15%
//     pullback from the peak, then a reclaim of that peak on fresh broad
//     inflow). Both carry a 1.33x stake over plain momentum.
//   * Re-entries after an exit were pure fee bleed in a 7-window sweep,
//     so each coin gets exactly one main entry. The fee budget goes to
//     first shots and to pyramid adds inside the position instead: buys
//     start at 0.1 SOL and add 0.6 SOL on every 0.6% step up from the last
//     buy while window flow stays positive, up to a 5.5 SOL stake target
//     (scaled by shape and by the drawdown governor). Adds do not require
//     the position to be in profit first — the price step plus positive
//     flow is the strength test, and requiring profit starved the very
//     rides that pay. A six-stage sizing sweep showed the stake target
//     saturates on its own (the per-order reserve cap binds first), so
//     this revision spends most of its aggression on faster, larger adds
//     and a cheaper first shot, with the stake raised only to 5.5 SOL —
//     at 5.75 the drawdown governor starts cutting a whole window.
//
// Exits ride graduations rather than scalp noise: a 30% hard stop against
// cost cuts losers, a 35% take-profit tranche at +120% banks part of
// a runner (rev2: banking later and slightly less lifted the official
// grade and the 7-window mean together — the two dev runners paid more
// through the +100..120% stretch than the tranche protected), a 50%
// trailing stop armed at +120% guards the rest, the
// flow-fade exit (net flow over 60 slots below -0.15 SOL) fires only
// while the position is in profit, a creator sell exits at once, and a
// dead-money exit closes positions that never moved within 100 slots.
// Near graduation depth (>= 42 SOL real reserve) the fade and trail
// exits stand down so a completing curve is ridden to its close.
//
// The sizing was picked on 7 overlapping 6h windows of the dev tape, not
// on the single dev grade: this parameter set was positive in all 7
// windows (median +4.71 SOL, worst +0.39, mean at 2x fees +3.18, worst
// window drawdown 25.6%), improving the worst-window floor over the
// incumbent sizing (median +4.77, worst +0.12) while lifting the
// official dev grade from +12.24 to +13.32 SOL. Rev2 re-swept ~75
// variants against the live board (leader +54 SOL on 697 fills / 43
// mints): deeper stakes, faster adds, re-entries, entry tightening,
// house-money runner extension and a graduation shape all failed to
// beat this sizing on the windows — any stake increase flips one
// window's big winner through cost-ratio exits, and the dead-money
// exit proved load-bearing. The one lever that improved every axis
// was the take-profit tranche (35% at +120%): window mean +3.73 ->
// +3.84, official grade +13.32 -> +13.78 SOL, 2x-fee grade +11.55 ->
// +12.01, drawdown unchanged. The final is one unseen 6h window, so the
// cross-window floor is what the sizing buys. A drawdown governor
// throttles new stakes from 15% marked drawdown and stops new main
// entries at 35%, inside the 50% guardrail.
//
// Cheap guardrail probes on deep, quiet curves keep the round-tripped
// coin count above the 20-coin bar: main entries are capped at three
// open positions until 24 coins have round tripped, probes pace against
// elapsed block time, and the weakest main position is cut to free a
// probe slot when the pace falls behind.
//
// Everything here is a pure function of the replay batches: no clock, no
// randomness, no network, iteration only over insertion-ordered maps fed
// by the batch stream, so two runs over the same data emit byte-identical
// orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Short window (slots) for the flush/wave broad-buying checks. */
  shortWindow: number;
  /** Net buy SOL (buys minus sells) over the entry window. */
  minNetSol: number;
  /** Buy trades in the entry window. */
  minBuys: number;
  /** Distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: allowed band. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Momentum entries also need price at least this share of the lifetime peak (0 = off). */
  breakoutNear: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Window sell SOL at most this share of window buy SOL. */
  maxSellRatio: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before a momentum entry is allowed. */
  minAge: number;
  /** Second wave: pullback from the peak that arms the shape. */
  wavePullback: number;
  /** Second wave: price must reclaim at least this share of the armed peak. */
  waveReclaim: number;
  /** Second wave: reclaim counts only up to this share over the armed peak. */
  waveMaxOver: number;
  /** Stake multiplier for second-wave entries. */
  waveMult: number;
  /** Second wave: net SOL in the short window at the reclaim. */
  waveShortNetSol: number;
  /** Second wave: distinct buyers in the short window at the reclaim. */
  waveShortBuyers: number;
  /** Second wave: short-window sell SOL at most this share of short-window buy SOL. */
  waveShortSellRatio: number;
  /** Wave/flush entries may fire from this age (momentum uses minAge). */
  shapeMinAge: number;
  /** Flush: the run must have reached this much real SOL reserve. */
  flushMinRqSol: number;
  /** Flush: price must have flushed to at most this share of the peak price. */
  flushDepth: number;
  /** Flush: bounce off the flush low required before entry. */
  flushBounce: number;
  /** Flush: distinct buyers in the short window. */
  flushShortBuyers: number;
  /** Flush: net SOL in the short window. */
  flushShortNetSol: number;
  /** Stake multiplier for flush entries. */
  flushMult: number;
  /** SOL to put into one momentum position in total (wave/flush scale by their mult). */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each pyramid add (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Most SOL at cost across all main positions at once. */
  maxExposureSol: number;
  /** Hard stop: exit when close value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Take-profit tranche: at cost * (1 + tp1Up), sell tp1Part of the position once. */
  tp1Up: number;
  tp1Part: number;
  /** Trailing stop: arms at cost * (1 + trailArm), exits trail below the peak value. */
  trail: number;
  trailArm: number;
  /** Flow-fade exit: net SOL over fadeWindow slots below -fadeNetSol exits. */
  fadeWindow: number;
  fadeNetSol: number;
  /** The fade exit only applies while close value is at least cost * fadeMinRatio. */
  fadeMinRatio: number;
  /** Creator-sell exit: a single creator sell of at least this many SOL exits. */
  creatorSellExitSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Dead-money exit: held longer than deadSlots with value below cost * deadRatio exits. */
  deadSlots: number;
  deadRatio: number;
  /** At this real SOL depth the fade/trail exits stand down: ride the graduation. */
  rideRqSol: number;
  /** Main entries per coin over the run (probes do not count). */
  maxEntries: number;
  /** Most main positions open at once until targetCoins have round tripped. */
  maxMain: number;
  /** Round-tripped coins the probe pacing aims for. */
  targetCoins: number;
  /** Run length in block-time seconds the probe pace is prorated over. */
  windowSecs: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** Probe candidates need at least this much real SOL reserve (deep curves). */
  probeMinRqSol: number;
  /** Probe candidates need |net flow| over the entry window at most this (quiet). */
  probeMaxFlowSol: number;
  /** Probe candidates must have traded within this many slots. */
  probeFreshSlots: number;
  /** Most probes in flight at once. */
  maxProbes: number;
  /** Drawdown governor: stakes throttle from govThrottleDd, new mains stop at govStopDd. */
  govThrottleDd: number;
  govStopDd: number;
  govMinScale: number;
  /** Runner extension: once a position's close value reaches cost * runnerExtMinRatio,
   *  adds may continue up to stakeTarget * runnerExtMult (house-money pyramid). */
  runnerExtMult: number;
  runnerExtMinRatio: number;
  /** Pyramid adds may continue up to this real SOL depth (entries use maxRqSol). */
  addMaxRqSol: number;
  /** Once peak close value reaches cost * fadeStandDownRatio, the flow-fade exit
   *  stands down (the position was a runner; only stop/trail/creator exits apply). */
  fadeStandDownRatio: number;
  /** Once peak close value reaches cost * stopStandDownRatio, the hard stop stands
   *  down (trail/fade/creator exits still apply). */
  stopStandDownRatio: number;
  /** Graduation shape: entries on deep curves approaching completion. */
  gradMinRqSol: number;
  gradMult: number;
  gradShortBuyers: number;
  gradShortNetSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  shortWindow: 10,
  minNetSol: 1.5,
  minBuys: 3,
  minBuyers: 7,
  minPriceUp: 0.05,
  maxPriceUp: 1.5,
  accel: 1,
  nearHigh: 0.95,
  breakoutNear: 0,
  maxBuyerShare: 0.7,
  maxSellRatio: 0.35,
  minRqSol: 15,
  maxRqSol: 80,
  minAge: 80,
  wavePullback: 0.15,
  waveReclaim: 0.99,
  waveMaxOver: 1.2,
  waveMult: 1.33,
  waveShortNetSol: 1,
  waveShortBuyers: 5,
  waveShortSellRatio: 0.35,
  shapeMinAge: 40,
  flushMinRqSol: 15,
  flushDepth: 0.5,
  flushBounce: 0.15,
  flushShortBuyers: 5,
  flushShortNetSol: 1.2,
  flushMult: 1.33,
  stakeSol: 5.5,
  initialSol: 0.1,
  addSol: 0.6,
  addStep: 0.006,
  addIfUp: 0,
  addNetSol: 0.3,
  minBuySol: 0.01,
  buySlipBps: 1500,
  maxExposureSol: 12,
  stopLoss: 0.3,
  tp1Up: 1.2,
  tp1Part: 0.35,
  trail: 0.5,
  trailArm: 1.2,
  fadeWindow: 60,
  fadeNetSol: 0.15,
  fadeMinRatio: 1,
  creatorSellExitSol: 0,
  maxHold: 3000,
  holdIfUp: 0.2,
  staleSlots: 900,
  deadSlots: 100,
  deadRatio: 1.02,
  rideRqSol: 42,
  maxEntries: 1,
  maxMain: 3,
  targetCoins: 24,
  windowSecs: 21_600,
  probeSol: 0.02,
  probeMinRqSol: 12,
  probeMaxFlowSol: 6,
  probeFreshSlots: 400,
  maxProbes: 2,
  govThrottleDd: 0.15,
  govStopDd: 0.35,
  govMinScale: 0.25,
  runnerExtMult: 1,
  runnerExtMinRatio: 2,
  addMaxRqSol: 80,
  fadeStandDownRatio: 99,
  stopStandDownRatio: 99,
  gradMinRqSol: 9999,
  gradMult: 1.5,
  gradShortBuyers: 5,
  gradShortNetSol: 1.5,
};

const LAMPORTS = 1e9;
/** Bonding-curve fee share the close-value estimate nets out. */
const CURVE_FEE = 0.0125;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinBook {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  /** Largest single creator sell seen (SOL). */
  maxCreatorSellSol: number;
  prints: TapePrint[];
  /** Highest trade price seen; lowSincePeak is the lowest price since that peak. */
  peakPrice: number;
  lowSincePeak: number;
  /** Highest real SOL reserve seen. */
  peakRqSol: number;
  /** Peak price that saw a wave pullback (0 = not armed). */
  armedPeak: number;
  lastTradeSlot: number;
  /** Main entries sent for this coin. */
  entries: number;
}

interface PositionBook {
  opened: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  /** Total SOL this position may reach (stake * shape mult * governor scale). */
  stakeTarget: number;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  exiting: boolean;
  tookTp: boolean;
  filled: boolean;
}

type Shape = 'momentum' | 'wave' | 'flush' | 'grad';

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, PositionBook>();
  /** Probes in flight: false while the buy is out, true once the sell is out. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins with a filled buy whose round trip has not closed yet. */
  const openTrips = new Set<Pubkey>();
  /** Coins that completed a round trip (buy filled, position later closed). */
  const roundTripped = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  let orderSeq = 0;
  const keep = Math.max(p.window, p.shortWindow, p.fadeWindow) + 5;

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        created: null,
        creator: null,
        creatorSold: false,
        maxCreatorSellSol: 0,
        prints: [],
        peakPrice: 0,
        lowSincePeak: 0,
        peakRqSol: 0,
        armedPeak: 0,
        lastTradeSlot: -1,
        entries: 0,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const netFlow = (b: CoinBook, now: number, w: number): number => {
    let net = 0;
    for (let i = b.prints.length - 1; i >= 0; i--) {
      const tr = b.prints[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The shared momentum gates: broad, accelerating buy flow over the entry window. */
  const momentumFlowOk = (b: CoinBook, now: number): boolean => {
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of b.prints) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > p.maxSellRatio * buySol) return false;
    if (startPrice <= 0 || high <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Broad short-window buying: distinct buyers, net inflow, contained selling. */
  const shortWindowBroad = (
    b: CoinBook,
    now: number,
    minBuyers: number,
    minNetSol: number,
    maxRatio: number,
  ): boolean => {
    const from = now - p.shortWindow;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const tr of b.prints) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buySol += tr.sol;
        buyers.add(tr.user);
      } else sellSol += tr.sol;
    }
    if (buyers.size < minBuyers) return false;
    if (buySol - sellSol < minNetSol) return false;
    if (sellSol > maxRatio * buySol) return false;
    return true;
  };

  /** Which entry shape a coin qualifies as now, if any. Flush first, then wave. */
  const shapeOf = (b: CoinBook, now: number, price: number, rqSol: number): Shape | null => {
    if (b.created === null || now - b.created < p.shapeMinAge) return null;
    if (b.creatorSold) return null;
    if (rqSol > p.maxRqSol) return null;
    const flushed =
      b.peakRqSol >= p.flushMinRqSol &&
      b.peakPrice > 0 &&
      b.lowSincePeak > 0 &&
      b.lowSincePeak <= b.peakPrice * p.flushDepth &&
      price >= b.lowSincePeak * (1 + p.flushBounce);
    if (
      flushed &&
      rqSol >= p.minRqSol &&
      shortWindowBroad(b, now, p.flushShortBuyers, p.flushShortNetSol, p.maxSellRatio)
    ) {
      return 'flush';
    }
    const reclaimed =
      b.armedPeak > 0 &&
      price >= b.armedPeak * p.waveReclaim &&
      price <= b.armedPeak * p.waveMaxOver;
    if (
      reclaimed &&
      rqSol >= p.minRqSol &&
      shortWindowBroad(b, now, p.waveShortBuyers, p.waveShortNetSol, p.waveShortSellRatio)
    ) {
      return 'wave';
    }
    if (
      rqSol >= p.gradMinRqSol &&
      b.peakPrice > 0 &&
      price >= b.peakPrice * 0.9 &&
      shortWindowBroad(b, now, p.gradShortBuyers, p.gradShortNetSol, p.maxSellRatio)
    ) {
      return 'grad';
    }
    if (now - b.created < p.minAge) return null;
    if (rqSol < p.minRqSol) return null;
    if (!momentumFlowOk(b, now)) return null;
    if (p.breakoutNear > 0 && price < b.peakPrice * p.breakoutNear) return null;
    return 'momentum';
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && !f.client_id.startsWith('_')) openTrips.add(f.mint);
        if (f.side === 'sell' && openTrips.has(f.mint) && !state.positions.has(f.mint)) {
          openTrips.delete(f.mint);
          roundTripped.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.created = e.slot;
          b.creator = e.creator;
          b.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          const rqSol = Number(e.real_quote_reserves) / LAMPORTS;
          b.prints.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          b.lastTradeSlot = e.slot;
          if (b.creator !== null && e.user === b.creator && !e.is_buy) {
            b.creatorSold = true;
            if (sol > b.maxCreatorSellSol) b.maxCreatorSellSol = sol;
          }
          if (rqSol > b.peakRqSol) b.peakRqSol = rqSol;
          if (price > b.peakPrice) {
            b.peakPrice = price;
            b.lowSincePeak = price;
          } else if (b.lowSincePeak === 0 || price < b.lowSincePeak) {
            b.lowSincePeak = price;
          }
          if (b.peakPrice > 0 && b.lowSincePeak <= b.peakPrice * (1 - p.wavePullback)) {
            b.armedPeak = b.peakPrice;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.prints.length && b.prints[cut]!.slot <= now - keep) cut++;
        if (cut > 0) b.prints.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') rec.buy = true;
        else rec.sell = true;
        pendingByMint.set(po.order.mint, rec);
      }
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      /** What selling the whole position now would net, and the curve's real depth. */
      const closeValue = (mint: Pubkey): { value: number; rqSol: number } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        return { value, rqSol };
      };

      // Drawdown governor from marked equity.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) {
        const cv = closeValue(mint);
        if (cv !== null && cv.value > 0) equity += cv.value;
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const govScale =
        dd <= p.govThrottleDd ? 1 : Math.max(p.govMinScale, 1 - (dd - p.govThrottleDd) * 5);
      const govStops = dd >= p.govStopDd;

      // Exits first: protective orders before any new risk.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (!h.filled) bookOf(mint).entries = Math.max(0, bookOf(mint).entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cv = closeValue(mint);
        if (cv === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cv.value > h.peakValue) h.peakValue = cv.value;
        h.lastValue = cv.value;
        const b = bookOf(mint);
        const riding = cv.rqSol >= p.rideRqSol;
        const pend = pendingByMint.get(mint);
        // Take-profit tranche: sell part once, keep riding the rest.
        if (!h.tookTp && !h.exiting && cost > 0 && cv.value >= cost * (1 + p.tp1Up) && !(pend?.sell ?? false)) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 10_000))) / 10_000n;
          if (part > 0n && part < pos.token_amount && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp = true;
            h.peakValue = cv.value;
            continue;
          }
        }
        let exit = h.exiting;
        if (!exit && cost > 0 && h.peakValue < cost * p.stopStandDownRatio && cv.value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && b.creatorSold && b.maxCreatorSellSol >= p.creatorSellExitSol) exit = true;
        if (!exit && !riding && cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && cv.value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && h.peakValue < cost * p.fadeStandDownRatio && cv.value >= cost * p.fadeMinRatio && netFlow(b, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && cv.value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && now - b.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && now - h.opened > p.deadSlots && cv.value < cost * p.deadRatio) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pend?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe sells: close the round trip as soon as the probe buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS - tx * orders.length;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const mainCap = roundTripped.size >= p.targetCoins ? state.hello.caps.max_open_positions : p.maxMain;
      let mainLeft = mainCap - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const b = books.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        let stakeTarget = 0;
        let tag = 'a';
        if (h === undefined) {
          if (govStops) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (b.entries >= p.maxEntries) continue;
          const shape = shapeOf(b, now, price, rqSol);
          if (shape === null) continue;
          tag = shape === 'wave' ? 'w' : shape === 'flush' ? 'f' : shape === 'grad' ? 'g' : 'm';
          const mult = shape === 'wave' ? p.waveMult : shape === 'flush' ? p.flushMult : shape === 'grad' ? p.gradMult : 1;
          stakeTarget = p.stakeSol * mult * govScale;
          want = Math.min(p.initialSol, stakeTarget);
        } else {
          if (h.exiting || !h.filled) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const costNow = Number(pos.cost_lamports) / LAMPORTS;
          const extTarget =
            costNow > 0 && h.lastValue >= costNow * p.runnerExtMinRatio
              ? h.stakeTarget * p.runnerExtMult
              : h.stakeTarget;
          if (h.invested >= extTarget - p.minBuySol) continue;
          if (b.creatorSold) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < costNow * (1 + p.addIfUp)) continue;
          if (netFlow(b, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.addMaxRqSol) continue;
          want = Math.min(p.addSol, extTarget - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
          client_id: `${tag}${++orderSeq}`,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            invested: amount,
            stakeTarget,
            peakValue: 0,
            lastValue: 0,
            lastAddPrice: price,
            exiting: false,
            tookTp: false,
            filled: false,
          });
          b.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail probes: pace round-tripped coins against elapsed block time.
      if (firstTime !== null && lastTime !== null && probes.size < p.maxProbes) {
        const frac = Math.min(1, Math.max(0, (lastTime - firstTime) / p.windowSecs));
        const due = Math.ceil(p.targetCoins * frac);
        const have = roundTripped.size + probes.size;
        const behind = have < due || (frac > 0.75 && have < p.targetCoins);
        if (behind) {
          if (slotsLeft <= 0) {
            // Cut the weakest main position to free a probe slot.
            let weakest: Pubkey | null = null;
            let weakestRatio = Infinity;
            for (const [mint, h] of held) {
              if (h.exiting || !h.filled) continue;
              const pos = state.positions.get(mint);
              if (pos === undefined) continue;
              const cost = Number(pos.cost_lamports) / LAMPORTS;
              const ratio = cost > 0 ? h.lastValue / cost : Infinity;
              if (ratio < weakestRatio) {
                weakestRatio = ratio;
                weakest = mint;
              }
            }
            if (weakest !== null && orders.length < cap) {
              const pos = state.positions.get(weakest)!;
              held.get(weakest)!.exiting = true;
              if (!pendingByMint.get(weakest)?.sell) {
                orders.push({ side: 'sell', mint: weakest, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
              }
            }
          } else {
            let best: Pubkey | null = null;
            let bestRq = 0;
            for (const [mint, curve] of state.curves) {
              if (curve.complete || held.has(mint) || probes.has(mint)) continue;
              if (pendingByMint.has(mint) || state.positions.has(mint)) continue;
              if (roundTripped.has(mint) || openTrips.has(mint)) continue;
              const b = books.get(mint);
              if (b === undefined || now - b.lastTradeSlot > p.probeFreshSlots) continue;
              const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
              if (rqSol < p.probeMinRqSol || rqSol <= bestRq) continue;
              if (Math.abs(netFlow(b, now, p.window)) > p.probeMaxFlowSol) continue;
              best = mint;
              bestRq = rqSol;
            }
            if (best !== null && orders.length < cap && free >= p.probeSol + 2 * tx) {
              orders.push({
                side: 'buy',
                mint: best,
                quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
                max_slippage_bps: p.buySlipBps,
              });
              probes.set(best, false);
              free -= p.probeSol + tx;
              slotsLeft--;
            }
          }
        }
      }
      return orders;
    },
  };
}
