import { BudgetError, StopError, type Ctx } from './ctx.ts';
import { processItem } from './loop.ts';
import { maybeRetro } from './retro.ts';
import { nextQueued, recoverStale } from './queue.ts';
import fs from 'node:fs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface WorkOptions {
  watch?: boolean;
  pollMs?: number;
}

/** Process the queue until it is empty (or forever with watch). Items run one at a time. */
export async function work(ctx: Ctx, opts: WorkOptions = {}): Promise<number> {
  fs.rmSync(ctx.paths.stop, { force: true });
  recoverStale(ctx.paths);
  let processed = 0;
  try {
    for (;;) {
      const item = nextQueued(ctx.paths);
      if (!item) {
        if (!opts.watch) break;
        await sleep(opts.pollMs ?? 10_000);
        continue;
      }
      ctx.log(`[${item.id}] starting: ${item.title}`);
      await processItem(ctx, item);
      processed++;
      await maybeRetro(ctx);
    }
  } catch (err) {
    if (err instanceof StopError) ctx.log('Stopped.');
    else if (err instanceof BudgetError) ctx.log(`Stopped: ${err.message}`);
    else throw err;
  }
  return processed;
}
