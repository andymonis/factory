import type { Ctx } from '../ctx.ts';
import { commitPaths } from '../git.ts';
import { listItems } from '../queue.ts';
import { cliFor, listSpecs, saveSpec } from './spec.ts';

/**
 * When every item of an OpenSpec change is merged, archive it: the CLI merges the change's delta specs into
 * openspec/specs (the living description of the system) and moves the change to openspec/changes/archive.
 */
export async function archiveIfComplete(ctx: Ctx, change: string): Promise<boolean> {
  if (!ctx.config.spec.archiveOnComplete) return false;
  const items = listItems(ctx.paths).filter((i) => i.specChange === change);
  if (!items.length || items.some((i) => i.status !== 'merged')) return false;

  const cli = cliFor(ctx);
  if (!(await cli.isAvailable())) {
    ctx.log(`Spec "${change}" is fully implemented. Install the openspec CLI to archive it: openspec archive ${change} --yes`);
    return false;
  }
  const result = await cli.archive(ctx.paths.root, change);
  if (!result.ok) throw new Error(`openspec archive failed: ${result.problems.join(' ')}`);
  await commitPaths(
    ctx.paths.root,
    ['openspec/specs', `openspec/changes/${change}`, 'openspec/changes/archive'],
    `spec: archive ${change}`,
  );
  const state = listSpecs(ctx).find((s) => s.name === change);
  if (state) {
    state.status = 'archived';
    saveSpec(ctx, state);
  }
  ctx.log(`Spec "${change}" archived: its requirements are now part of openspec/specs`);
  return true;
}
