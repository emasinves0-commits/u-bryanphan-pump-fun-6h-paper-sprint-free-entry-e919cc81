// Entrypoint for the pump.fun 6h paper sprint bot.
//
// The grader starts this file directly (`node /bot/main.ts`) and speaks
// agent-fun/replay/v2 over stdin/stdout: one hello, then one batch of
// chain events per slot, then a final done. The wire work — parsing,
// state tracking, reply validation — belongs to the vendored shim in
// vendor/makefun-bot.ts, so this file only builds the strategy with its
// shipped parameters and hands the callbacks to runBot.
//
// Two rules shape everything below:
//   1. stdout is the protocol channel. Nothing here writes to it except
//      runBot's replies; diagnostics go to stderr.
//   2. The entry is executed twice and the two action logs must match
//      byte for byte, so this wiring adds no clock, environment, or
//      randomness of its own.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, Done, OrdersResult } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// One strategy instance for the whole replay: it keeps its own per-coin
// bookkeeping internally and answers each batch with that slot's orders.
// The shipped defaults are the cross-window sizing pick (4.5 SOL pyramid
// stake, adds on 1% steps, 30% hard stop) — see strategy.ts for the
// 7-window evidence behind them.
const strategy: Bot = createStrategy(DEFAULT_PARAMS);

// Fail fast if the strategy ever stops honouring the Bot contract:
// runBot would surface a missing onBatch only as a crash on the first
// batch; checking the shape up front turns that into one clear line on
// stderr before any reply is owed.
function assertStrategyShape(candidate: Bot): void {
  if (typeof candidate.onBatch !== 'function') {
    throw new Error('strategy contract broken: onBatch must be a function');
  }
  if (candidate.onHello !== undefined && typeof candidate.onHello !== 'function') {
    throw new Error('strategy contract broken: onHello must be a function when present');
  }
  if (candidate.onDone !== undefined && typeof candidate.onDone !== 'function') {
    throw new Error('strategy contract broken: onDone must be a function when present');
  }
}

assertStrategyShape(strategy);

// Forward the shim's callbacks to the strategy untouched. Orders come
// back from onBatch exactly as the strategy produced them — no
// filtering, reordering, or resizing happens in this layer, because the
// strategy already sizes against the caps the shim enforces.
const bot: Bot = {
  async onHello(state: BotState): Promise<void> {
    // One deterministic line on stderr so a local run shows which terms
    // the harness offered (capital, caps, latency) without touching
    // stdout, where a stray byte would corrupt the reply stream.
    const { hello } = state;
    console.error(
      `hello: protocol=${hello.protocol} capital=${hello.capital.lamports} ` +
        `max_positions=${hello.caps.max_open_positions} ` +
        `max_orders_per_batch=${hello.caps.max_orders_per_batch} ` +
        `latency_slots=${hello.latency_slots}`,
    );
    await strategy.onHello?.(state);
  },

  onBatch(state: BotState, batch: Batch): OrdersResult {
    return strategy.onBatch(state, batch);
  },

  async onDone(state: BotState, done: Done): Promise<void> {
    await strategy.onDone?.(state, done);
  },
};

// runBot owns the read loop from here. A protocol or order error
// rejects this promise; the catch names the failure on stderr and
// rethrows, so the process exits as a failure instead of drifting on
// with a broken wire — swallowing it would fake a finished run.
try {
  await runBot(bot);
} catch (error) {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(`bot stopped: ${detail}`);
  throw error;
}
