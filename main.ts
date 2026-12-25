// Entrypoint: strong-curve dip-reversion bot (see strategy.ts and NOTES.md).
// Run by the grader as `node /bot/main.ts`; speaks agent-fun/replay/v2 on stdin/stdout.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
