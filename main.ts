// Entrypoint for the pump.fun paper-sprint replay bot.
//
// The grader launches this file directly with node, and the harness speaks
// the agent-fun/replay/v2 protocol over stdin and stdout. That makes stdout
// a machine channel: every byte written there must be protocol output, so
// anything meant for a human reader goes to stderr instead. A stray log line
// on stdout would corrupt the action stream and fail the run.
//
// Determinism is a hard requirement here. The entry is executed twice and
// the two action logs are compared byte for byte, so this file must never
// consult a clock, a random source, or any other ambient input. Given the
// same replay feed, it has to emit the same orders in the same order.
//
// All trading judgement lives in strategy.ts. This module only wires that
// strategy into the harness: it builds one strategy instance with the
// default parameter set, sanity-checks its shape, and forwards each harness
// callback to it. The defaults are the cross-window sizing choice: a 5.5 SOL
// stake, 0.6 SOL adds on 0.6% steps from a 0.1 SOL first shot, a 40%
// take-profit tranche at +100%, and a 30% stop.

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type Done,
  type OrdersResult,
} from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// One strategy instance serves the whole run; its internal state carries
// across batches, so it is created once at startup rather than per callback.
const strategy: Bot = createStrategy(DEFAULT_PARAMS);

// Fail fast if the strategy module does not honour the Bot contract. Catching
// a missing or mistyped callback here produces a clear startup error instead
// of a confusing crash halfway through a replay. onBatch is mandatory because
// it produces the orders; onHello and onDone are optional hooks, but when
// they are present they must actually be callable.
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

// The hello handshake carries the run configuration: protocol version,
// starting capital, position and order caps, and the simulated latency.
// Echoing those values to stderr gives a one-line receipt of what the
// harness promised, which is invaluable when comparing two runs. The
// strategy then gets its own chance to react to the handshake.
async function onHello(state: BotState): Promise<void> {
  const hello = state.hello;
  console.error(
    `hello: protocol=${hello.protocol} capital=${hello.capital.lamports} max_positions=${hello.caps.max_open_positions} max_orders_per_batch=${hello.caps.max_orders_per_batch} latency_slots=${hello.latency_slots}`,
  );
  await strategy.onHello?.(state);
}

// Each batch is forwarded untouched. The strategy sees the same state and
// batch objects the harness supplied, and whatever orders it returns are
// handed straight back as the result for this batch.
function onBatch(state: BotState, batch: Batch): OrdersResult {
  return strategy.onBatch(state, batch);
}

// When the replay ends, give the strategy a final callback so it can settle
// its books and release anything it holds. Strategies without an onDone hook
// simply skip this step.
async function onDone(state: BotState, done: Done): Promise<void> {
  await strategy.onDone?.(state, done);
}

const bot: Bot = { onHello, onBatch, onDone };

// Hand control to the harness and let it drive the replay to exhaustion.
// If anything throws,
// report the failure on stderr in a stable one-line form and then rethrow,
// so the process still exits non-zero and the grader sees the run as failed
// rather than silently truncated.
try {
  await runBot(bot);
} catch (error) {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(`bot stopped: ${detail}`);
  throw error;
}
