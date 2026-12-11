// Pump Sprint bot: hybrid dip/pullback + trend-filtered entries on the
// pump.fun replay. Dip buying inside an EMA uptrend is the main engine;
// positions are added to on continued dips near entry, cut by stop /
// trailing / time exits, and stakes shrink under drawdown. Parameters in
// strategy.ts were measured on the kit dev dataset (24h replay plus four
// disjoint 6h windows) before this wiring was finalized.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

const strategy = createStrategy(PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
