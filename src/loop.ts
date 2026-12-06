import { BudgetError, StopError, checkStop, type Ctx } from './ctx.ts';
import {
  commitAll,
  diffAgainst,
  ensureWorktree,
  mergeIntoBase,
  removeWorktree,
  runSetup,
  updateFromBase,
  branchName,
} from './git.ts';
import { runGates, formatGateFailure } from './gates.ts';
import { loadItem, saveItem, type Status, type WorkItem } from './queue.ts';
import { emit, readArtifact, writeArtifact } from './runlog.ts';
import path from 'node:path';
import { changeDir, tickTaskGroups } from './openspec.ts';
import { verifyLive } from './live.ts';
import { build } from './stages/build.ts';
import { archiveIfComplete } from './stages/archive.ts';
import { plan } from './stages/plan.ts';
import { validate } from './stages/validate.ts';

function setStatus(ctx: Ctx, item: WorkItem, status: Status, note?: string): void {
  // ask() accumulates cost on disk; keep it rather than overwriting with the in-memory copy
  item.costUsd = loadItem(ctx.paths, item.id).costUsd;
  item.status = status;
  if (note) item.notes.push(note);
  saveItem(ctx.paths, item);
  emit(ctx.paths, item.id, 'status', { status, note });
  ctx.log(`[${item.id}] ${status}${note ? ` - ${note}` : ''}`);
}

/**
 * Inner loop: plan once, then build -> validate until green or out of attempts.
 * Every failed validation is sent back to the builder as feedback.
 */
export async function processItem(ctx: Ctx, item: WorkItem): Promise<WorkItem> {
  item.branch = branchName(item);
  try {
    const wt = await ensureWorktree(ctx.paths, ctx.config, item);
    await runSetup(ctx.config, wt);

    let planText = readArtifact(ctx.paths, item.id, 'plan.md');
    if (!planText) {
      setStatus(ctx, item, 'planning');
      planText = await plan(ctx, item, wt);
      writeArtifact(ctx.paths, item.id, 'plan.md', planText);
    }

    let feedback: string | null = item.humanFeedback ?? null;
    delete item.humanFeedback;
    let sessionId: string | undefined;

    while (item.attempts < ctx.config.maxIterations) {
      checkStop(ctx);
      item.attempts++;
      const n = item.attempts;

      setStatus(ctx, item, 'building', `attempt ${n}/${ctx.config.maxIterations}`);
      const built = await build(ctx, item, wt, planText, feedback, sessionId);
      sessionId = built.sessionId;
      writeArtifact(ctx.paths, item.id, `attempt-${n}-build.md`, built.summary);
      if (item.specChange && item.taskGroups?.length) {
        tickTaskGroups(path.join(changeDir(wt, item.specChange), 'tasks.md'), item.taskGroups);
      }
      await commitAll(wt, `factory(${item.id}): attempt ${n}`);

      setStatus(ctx, item, 'validating');
      const validation = await validate(ctx, loadItem(ctx.paths, item.id), wt);
      emit(ctx.paths, item.id, 'iteration', {
        attempt: n,
        passed: validation.passed,
        failedGates: validation.failedGates,
        gates: validation.gates.map((g) => ({ name: g.name, passed: g.passed, durationMs: g.durationMs })),
      });

      if (validation.passed) {
        writeArtifact(ctx.paths, item.id, `attempt-${n}-validation.md`, 'PASSED\n');
        return await finish(ctx, item, wt);
      }
      writeArtifact(ctx.paths, item.id, `attempt-${n}-validation.md`, validation.report);
      feedback = validation.report;
      ctx.log(`[${item.id}] sent back (${validation.failedGates.join(', ')})`);
    }
    setStatus(ctx, item, 'needs-human', `still failing after ${item.attempts} attempts; see .factory/runs/${item.id}`);
  } catch (err) {
    if (err instanceof StopError || (err instanceof BudgetError && err.scope === 'day')) {
      setStatus(ctx, item, 'queued', `paused: ${err.message}`);
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    setStatus(ctx, item, 'needs-human', message.slice(0, 500));
  }
  return item;
}

/** Item is green: auto-merge if policy allows, otherwise wait for a human. */
async function finish(ctx: Ctx, item: WorkItem, wt: string): Promise<WorkItem> {
  const diff = await diffAgainst(wt, ctx.config.baseBranch);
  const small = diff.changedLines <= ctx.config.autoMergeMaxChangedLines;
  if (ctx.config.autonomy === 'auto-on-green' && small) {
    return mergeItem(ctx, item);
  }
  const why = ctx.config.autonomy === 'manual' ? 'manual mode' : `diff too large (${diff.changedLines} lines)`;
  setStatus(ctx, item, 'ready-for-review', `${why}; approve with: factory approve ${item.id}`);
  return item;
}

/** Merge an item's branch into the base branch (after re-checking against any changes to base). */
export async function mergeItem(ctx: Ctx, item: WorkItem): Promise<WorkItem> {
  const wt = await ensureWorktree(ctx.paths, ctx.config, item);
  const updated = await updateFromBase(wt, ctx.config.baseBranch);
  if (!updated.ok) {
    setStatus(ctx, item, 'needs-human', updated.reason);
    return item;
  }
  if (updated.updatedFromBase) {
    const gates = await runGates(wt, ctx.config.gates);
    if (!gates.passed) {
      const failure = gates.results.filter((r) => !r.passed).map(formatGateFailure).join('\n\n');
      writeArtifact(ctx.paths, item.id, 'post-update-validation.md', failure);
      setStatus(ctx, item, 'needs-human', 'gates fail after merging latest base; see post-update-validation.md');
      return item;
    }
  }
  const merged = await mergeIntoBase(ctx.paths, item);
  if (!merged.ok) {
    setStatus(ctx, item, 'needs-human', `merge into ${ctx.config.baseBranch} failed: ${merged.reason}`);
    return item;
  }
  await removeWorktree(ctx.paths, item);
  setStatus(ctx, item, 'merged', `merged into ${ctx.config.baseBranch}`);
  if (item.specChange) {
    try {
      await archiveIfComplete(ctx, item.specChange);
    } catch (err) {
      ctx.log(`[${item.id}] could not archive spec ${item.specChange}: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (ctx.config.app) {
    try {
      await verifyLive(ctx, item.id);
    } catch (err) {
      ctx.log(`[${item.id}] live verification could not run: ${err instanceof Error ? err.message : err}`);
    }
  }
  return item;
}

/** Human rejects an item with feedback: it goes back to the queue and the builder must address the feedback. */
export function requeueWithFeedback(ctx: Ctx, item: WorkItem, feedback: string): WorkItem {
  item.humanFeedback = feedback;
  item.attempts = 0;
  emit(ctx.paths, item.id, 'human-feedback', { feedback });
  setStatus(ctx, item, 'queued', `human feedback: ${feedback}`);
  return item;
}
