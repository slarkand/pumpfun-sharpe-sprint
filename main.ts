// Pump.fun Sharpe Sprint entry: a low-volatility paper scalper.
//
// Wiring only — every decision lives in strategy.ts. The bot reads the
// agent-fun/replay/v2 stream through the vendored shim, answers one reply
// per batch, and never reads the clock, the environment or Math.random.
// All randomness, if any is needed, is seeded from state.hello.seed.

import { runBot } from './vendor/makefun-bot.ts';
import { QuietScalper } from './strategy.ts';

const brain = new QuietScalper();

await runBot({
  onHello(state) {
    console.error(
      `sharpe-scalper ready: capital=${state.hello.capital.lamports} lamports ` +
        `seed=${state.hello.seed} max_positions=${state.hello.caps.max_open_positions}`,
    );
  },
  onBatch(state, batch) {
    return brain.decide(state, batch);
  },
  onDone(state, done) {
    console.error(
      `sharpe-scalper done: reason=${done.reason} cash=${state.cash} positions=${state.positions.size}`,
    );
  },
});
