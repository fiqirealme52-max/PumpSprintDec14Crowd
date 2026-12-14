// Entrypoint: wire the strategy into the harness runner.
//
// All trading logic lives in strategy.ts (createBot); this file only
// connects it to the vendor SDK so the strategy stays unit-testable and
// sweepable without touching the runner.

import { runBot } from "./vendor/makefun-bot.ts";
import { createBot } from "./strategy.ts";

// Default parameters ship as-is; for a sweep, pass overrides here, e.g.
// createBot({ stakeSol: 0.15, takeProfit: 0.22 }) -- see DEFAULT_PARAMS
// in strategy.ts for every tunable threshold.
const bot = createBot();

runBot({
  onBatch(state: unknown, batch: Parameters<typeof bot.onBatch>[1]) {
    return bot.onBatch(state, batch);
  },
});
