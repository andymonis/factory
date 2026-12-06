import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent, AgentRequest } from './agents/types.ts';
import { DEFAULT_CONFIG } from './config.ts';
import type { Ctx } from './ctx.ts';
import { itemStats, splitAt, summarise } from './metrics.ts';
import { makePaths } from './paths.ts';
import { createItem, loadItem, saveItem } from './queue.ts';
import { approveProposal, evidenceFor, listProposals, maybeRetro, pendingItems, rejectProposal, retro } from './retro.ts';
import { ensureDirs, loadRules, systemPrompt } from './rules.ts';
import { emit, writeArtifact } from './runlog.ts';

let root: string;
let requests: AgentRequest[];
let proposals: object[];

function ctx(over: Partial<typeof DEFAULT_CONFIG.learning> = {}): Ctx {
  const agent: Agent = {
    async run(req) {
      requests.push(req);
      return { text: '', costUsd: 0.05, isError: false, structured: { proposals } };
    },
  };
  return {
    paths: makePaths(root),
    agent,
    log: () => {},
    config: { ...DEFAULT_CONFIG, learning: { ...DEFAULT_CONFIG.learning, ...over } },
  };
}

/** A merged item that needed `failures` send-backs before passing. */
function finishedItem(title: string, failures: number, over: Partial<ReturnType<typeof createItem>> = {}) {
  const paths = makePaths(root);
  const item = createItem(paths, { title, description: '' });
  for (let n = 1; n <= failures + 1; n++) {
    const ok = n === failures + 1;
    emit(paths, item.id, 'iteration', { attempt: n, passed: ok });
    writeArtifact(paths, item.id, `attempt-${n}-validation.md`, ok ? 'PASSED\n' : `Gate "test" failed: ECONNREFUSED postgres`);
  }
  Object.assign(item, { status: 'merged', attempts: failures + 1, costUsd: 1, ...over });
  saveItem(paths, item);
  return item;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-retro-')));
  ensureDirs(makePaths(root));
  requests = [];
  proposals = [{ title: 'Start the DB first', rule: 'Run `docker compose up -d db` before integration tests.', rationale: 'Repeated ECONNREFUSED', evidence: ['F-001', 'F-002'] }];
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('learning loop', () => {
  it('computes first-pass rate, iterations and escapes', () => {
    const smooth = finishedItem('smooth', 0);
    finishedItem('rework', 2);
    const prod = createItem(makePaths(root), { title: 'bug', description: '', source: 'production', parentId: smooth.id });
    const stats = itemStats(makePaths(root));
    expect(stats).toHaveLength(2); // the unfinished production item is not counted
    const s = summarise(stats)!;
    expect(s.firstPassRate).toBe(0.5);
    expect(s.avgIterations).toBe(2);
    expect(s.escapeRate).toBe(0.5);
    expect(prod.status).toBe('queued');
  });

  it('proposes rules from failure evidence and waits for approval', async () => {
    finishedItem('smooth', 0);
    finishedItem('flaky db', 2);
    const c = ctx();
    const created = await retro(c);

    expect(created).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('ECONNREFUSED postgres');
    expect(requests[0]!.prompt).not.toContain('F-001: smooth');
    expect(loadRules(c.paths)).not.toContain('docker compose');
    expect(pendingItems(c.paths)).toHaveLength(0);
  });

  it('adopts an approved rule into every agent prompt, and reverts it', async () => {
    finishedItem('flaky db', 2);
    const c = ctx();
    const [p] = await retro(c);
    approveProposal(c, p!.id);
    expect(systemPrompt(c.paths, 'build')).toContain('docker compose up -d db');

    rejectProposal(c, p!.id);
    expect(systemPrompt(c.paths, 'build')).not.toContain('docker compose');
    expect(listProposals(c.paths)[0]!.status).toBe('rejected');
  });

  it('skips the agent when nothing went wrong, and does not repeat known rules', async () => {
    finishedItem('smooth', 0);
    const c = ctx();
    expect(await retro(c)).toEqual([]);
    expect(requests).toHaveLength(0);

    finishedItem('flaky db', 2);
    expect(await retro(c)).toHaveLength(1);
    finishedItem('flaky again', 2);
    expect(await retro(c)).toEqual([]); // same rule text proposed again is dropped
  });

  it('auto-approves when configured and only triggers after enough finished items', async () => {
    finishedItem('flaky db', 2);
    const c = ctx({ autoApprove: true, retroEveryItems: 2 });
    await maybeRetro(c);
    expect(requests).toHaveLength(0);

    finishedItem('another', 0);
    await maybeRetro(c);
    expect(requests).toHaveLength(1);
    expect(loadRules(c.paths)).toContain('docker compose up -d db');
  });

  it('includes human rejections and production escapes as evidence', () => {
    const paths = makePaths(root);
    const item = finishedItem('ui', 0);
    emit(paths, item.id, 'human-feedback', { feedback: 'use zod for validation' });
    expect(evidenceFor(paths, loadItem(paths, item.id))).toContain('use zod for validation');
  });

  it('splits quality before and after a rule', () => {
    const a = finishedItem('old', 2);
    a.createdAt = '2026-01-01T00:00:00.000Z';
    saveItem(makePaths(root), a);
    const b = finishedItem('new', 0);
    b.createdAt = '2026-06-01T00:00:00.000Z';
    saveItem(makePaths(root), b);
    const { before, after } = splitAt(itemStats(makePaths(root)), '2026-03-01T00:00:00.000Z');
    expect(before!.firstPassRate).toBe(0);
    expect(after!.firstPassRate).toBe(1);
  });
});
