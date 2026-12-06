import fs from 'node:fs';
import path from 'node:path';
import type { FactoryConfig } from './config.ts';
import type { Paths } from './paths.ts';
import type { WorkItem } from './queue.ts';
import { run } from './proc.ts';

export async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

export async function tryGit(cwd: string, args: string[]) {
  return run('git', args, { cwd });
}

export async function assertRepoReady(root: string, baseBranch: string): Promise<void> {
  const inside = await tryGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) throw new Error(`${root} is not a git repository (run git init and make an initial commit)`);
  const head = await tryGit(root, ['rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0) throw new Error('The repository needs at least one commit');
  const branch = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== baseBranch) {
    throw new Error(`Base branch is "${baseBranch}" but "${branch}" is checked out (change baseBranch in .factory/config.json)`);
  }
}

export function branchName(item: WorkItem): string {
  return `factory/${item.id}`;
}

export function worktreePath(paths: Paths, item: WorkItem): string {
  return path.join(paths.worktrees, item.id);
}

/** Create (or reuse) the item's isolated worktree + branch. */
export async function ensureWorktree(paths: Paths, config: FactoryConfig, item: WorkItem): Promise<string> {
  const wt = worktreePath(paths, item);
  if (fs.existsSync(wt)) return wt;
  fs.mkdirSync(paths.worktrees, { recursive: true });
  const branch = branchName(item);
  const exists = (await tryGit(paths.root, ['rev-parse', '--verify', branch])).code === 0;
  await git(paths.root, exists ? ['worktree', 'add', wt, branch] : ['worktree', 'add', '-b', branch, wt, config.baseBranch]);
  return wt;
}

export async function removeWorktree(paths: Paths, item: WorkItem): Promise<void> {
  const wt = worktreePath(paths, item);
  if (fs.existsSync(wt)) await tryGit(paths.root, ['worktree', 'remove', '--force', wt]);
}

/** Commit everything in the worktree. Returns false when there was nothing to commit. */
export async function commitAll(cwd: string, message: string): Promise<boolean> {
  await git(cwd, ['add', '-A']);
  const staged = await tryGit(cwd, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) return false;
  await git(cwd, ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', message]);
  return true;
}

/** Commit only the given paths (other staged or dirty files are left alone). Returns false if nothing changed. */
export async function commitPaths(root: string, paths: string[], message: string): Promise<boolean> {
  for (const p of paths) await tryGit(root, ['add', '-A', '--', p]);
  const staged = (await git(root, ['diff', '--cached', '--name-only', '--', ...paths])).split('\n').filter(Boolean);
  if (!staged.length) return false;
  await git(root, ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', message, '--', ...staged]);
  return true;
}

export interface DiffInfo {
  stat: string;
  patch: string;
  changedLines: number;
}

export async function diffAgainst(cwd: string, base: string, maxPatchChars = 60_000): Promise<DiffInfo> {
  const range = `${base}...HEAD`;
  const stat = await git(cwd, ['diff', '--stat', range]);
  const numstat = await git(cwd, ['diff', '--numstat', range]);
  const patchFull = (await tryGit(cwd, ['diff', range])).stdout;
  const changedLines = numstat
    .split('\n')
    .filter(Boolean)
    .reduce((sum, l) => {
      const [add, del] = l.split('\t');
      return sum + (Number(add) || 0) + (Number(del) || 0);
    }, 0);
  const patch =
    patchFull.length > maxPatchChars ? patchFull.slice(0, maxPatchChars) + '\n... [diff truncated]' : patchFull;
  return { stat, patch, changedLines };
}

export async function runSetup(config: FactoryConfig, cwd: string): Promise<void> {
  if (!config.setupCommand || !fs.existsSync(path.join(cwd, 'package.json'))) return;
  const r = await run(config.setupCommand, [], { cwd, shell: true, timeoutMs: 600_000 });
  if (r.code !== 0) throw new Error(`setup command failed: ${(r.stderr || r.stdout).slice(-2000)}`);
}

/** A factory-owned detached checkout of the base branch, used to run the live app without touching the user's checkout. */
export async function prepareLiveCheckout(paths: Paths, base: string): Promise<string> {
  const dir = path.join(paths.worktrees, '_live');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(paths.worktrees, { recursive: true });
    await git(paths.root, ['worktree', 'add', '--detach', dir, base]);
    return dir;
  }
  await git(dir, ['reset', '--hard', '-q']);
  await git(dir, ['clean', '-fdq']);
  await git(dir, ['checkout', '--detach', '-q', base]);
  return dir;
}

export type MergeOutcome = { ok: true; updatedFromBase: boolean } | { ok: false; reason: string };

/** Bring the base branch into the item's worktree (aborting on conflict). */
export async function updateFromBase(wt: string, base: string): Promise<MergeOutcome> {
  const r = await tryGit(wt, ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'merge', '--no-edit', base]);
  if (r.code !== 0) {
    await tryGit(wt, ['merge', '--abort']);
    return { ok: false, reason: `merging ${base} into the branch conflicts: ${(r.stdout + r.stderr).trim().slice(-500)}` };
  }
  return { ok: true, updatedFromBase: !/Already up to date/i.test(r.stdout) };
}

export async function mergeIntoBase(paths: Paths, item: WorkItem): Promise<MergeOutcome> {
  const msg = `factory: ${item.id} ${item.title}`;
  const r = await tryGit(paths.root, [
    '-c', 'user.name=factory', '-c', 'user.email=factory@localhost',
    'merge', '--no-ff', '-m', msg, branchName(item),
  ]);
  if (r.code !== 0) {
    await tryGit(paths.root, ['merge', '--abort']);
    return { ok: false, reason: (r.stderr || r.stdout).trim().slice(-500) };
  }
  return { ok: true, updatedFromBase: false };
}
