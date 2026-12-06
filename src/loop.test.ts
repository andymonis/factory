import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent, AgentRequest, AgentResult } from './agents/types.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from './config.ts';
import type { Ctx } from './ctx.ts';
import { mergeItem, processItem, requeueWithFeedback } from './loop.ts';
import { makePaths } from './paths.ts';
import { createItem, loadItem, nextQueued } from './queue.ts';
import { ensureDirs } from './rules.ts';
import { intake } from './stages/intake.ts';

const PASSING = 'process.exit(0);\n';
const FAILING = 'console.error("boom: expected 2 got 3"); process.exit(1);\n';

class FakeAgent implements Agent {
  buildCalls: AgentRequest[] = [];
  /** test.js content per build call (last one repeats) */
  builds: string[];
  review: object;
  constructor(builds: string[], review?: object) {
    this.builds = builds;
    this.review = review ?? {
      verdict: 'pass',
      summary: 'ok',
      criteria: [{ criterion: 'works', met: true, evidence: 'test.js' }],
      issues: [],
    };
  }
  async run(req: AgentRequest): Promise<AgentResult> {
    const base = { costUsd: 0.1, isError: false };
    if (req.role === 'plan') return { ...base, text: 'the plan' };
    if (req.role === 'build') {
      const n = this.buildCalls.push(req);
      const content = this.builds[Math.min(n - 1, this.builds.length - 1)]!;
      fs.writeFileSync(path.join(req.cwd, 'test.js'), content);
      return { ...base, text: `built ${n}`, sessionId: 's1' };
    }
    return { ...base, text: '', structured: this.review };
  }
}

let root: string;
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function makeCtx(agent: Agent, over: Partial<FactoryConfig> = {}): Ctx {
  const config: FactoryConfig = {
    ...DEFAULT_CONFIG,
    setupCommand: null,
    gates: [{ name: 'test', command: 'node test.js', timeoutSec: 30 }],
    ...over,
  };
  return { paths: makePaths(root), config, agent, log: () => {} };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-test-')));
  sh(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'README.md'), '# app\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '.factory/\n');
  sh(root, 'add', '-A');
  sh(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  ensureDirs(makePaths(root));
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const newItem = () =>
  createItem(makePaths(root), { title: 'Add thing', description: 'd', acceptanceCriteria: ['works'] });

describe('inner loop', () => {
  it('sends validation failures back to the builder, then auto-merges when green', async () => {
    const agent = new FakeAgent([FAILING, PASSING]);
    const ctx = makeCtx(agent, { autonomy: 'auto-on-green' });
    const item = await processItem(ctx, newItem());

    expect(item.status).toBe('merged');
    expect(item.attempts).toBe(2);
    expect(agent.buildCalls[1]!.prompt).toContain('Gate "test" failed');
    expect(agent.buildCalls[1]!.prompt).toContain('boom: expected 2 got 3');
    expect(agent.buildCalls[1]!.resumeSessionId).toBe('s1');
    expect(fs.existsSync(path.join(root, 'test.js'))).toBe(true);
    expect(loadItem(ctx.paths, item.id).costUsd).toBeCloseTo(0.4); // plan + 2 builds + 1 review
  });

  it('waits for approval in manual mode, then merges on approve', async () => {
    const ctx = makeCtx(new FakeAgent([PASSING]));
    const item = await processItem(ctx, newItem());
    expect(item.status).toBe('ready-for-review');
    expect(fs.existsSync(path.join(root, 'test.js'))).toBe(false);

    expect((await mergeItem(ctx, item)).status).toBe('merged');
    expect(fs.existsSync(path.join(root, 'test.js'))).toBe(true);
  });

  it('parks the item for a human when attempts are exhausted', async () => {
    const ctx = makeCtx(new FakeAgent([FAILING]), { maxIterations: 2 });
    const item = await processItem(ctx, newItem());
    expect(item.status).toBe('needs-human');
    expect(item.attempts).toBe(2);
  });

  it('does not trust a "pass" verdict when a criterion is unmet', async () => {
    const review = {
      verdict: 'pass',
      summary: 'looks fine',
      criteria: [{ criterion: 'handles empty input', met: false, evidence: 'no test' }],
      issues: [],
    };
    const agent = new FakeAgent([PASSING], review);
    const ctx = makeCtx(agent, { maxIterations: 2 });
    const item = await processItem(ctx, newItem());
    expect(item.status).toBe('needs-human');
    expect(agent.buildCalls.at(-1)!.prompt).toContain('handles empty input');
  });

  it('feeds human rejection feedback to the next build', async () => {
    const agent = new FakeAgent([PASSING]);
    const ctx = makeCtx(agent);
    const item = await processItem(ctx, newItem());
    requeueWithFeedback(ctx, item, 'use a Map not an array');
    const again = await processItem(ctx, loadItem(ctx.paths, item.id));
    expect(again.status).toBe('ready-for-review');
    expect(agent.buildCalls.at(-1)!.prompt).toContain('use a Map not an array');
  });
});

describe('queue and intake', () => {
  it('only offers items whose dependencies are merged', () => {
    const paths = makePaths(root);
    const a = createItem(paths, { title: 'a', description: '' });
    const b = createItem(paths, { title: 'b', description: '', dependsOn: [a.id], priority: 1 });
    expect(nextQueued(paths)?.id).toBe(a.id);
    a.status = 'merged';
    fs.writeFileSync(path.join(paths.queue, `${a.id}.json`), JSON.stringify(a));
    expect(nextQueued(paths)?.id).toBe(b.id);
  });

  it('creates items from the intake agent and drops forward dependencies', async () => {
    const agent: Agent = {
      async run() {
        return {
          text: '',
          costUsd: 0,
          isError: false,
          structured: {
            summary: 's',
            items: [
              { title: 'one', description: '', acceptanceCriteria: ['x'], dependsOn: [1] },
              { title: 'two', description: '', acceptanceCriteria: ['y'], dependsOn: [0] },
            ],
          },
        };
      },
    };
    const [one, two] = await intake(makeCtx(agent), 'build it');
    expect(one!.dependsOn).toEqual([]);
    expect(two!.dependsOn).toEqual([one!.id]);
  });
});
