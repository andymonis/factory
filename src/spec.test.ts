import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent, AgentRequest, AgentResult } from './agents/types.ts';
import { DEFAULT_CONFIG } from './config.ts';
import type { Ctx } from './ctx.ts';
import { parseChange, parseTasks, tickTaskGroups, validateStructure, type OpenSpecCli } from './openspec.ts';
import { makePaths } from './paths.ts';
import { listItems } from './queue.ts';
import { ensureDirs } from './rules.ts';
import { approveSpec, draftSpec, loadSpec, reviseSpec } from './stages/spec.ts';
import { work } from './worker.ts';

const GOOD_SPEC = `## Purpose
Greeting people.

## ADDED Requirements

### Requirement: Greeting
The system SHALL greet a user by name.

#### Scenario: Known name
- GIVEN a user named Ada
- WHEN the greeting is requested
- THEN the response says "Hello, Ada"

#### Scenario: Missing name
- WHEN no name is supplied
- THEN the response says "Hello, world"

### Requirement: Health
The system SHALL expose a health endpoint.

#### Scenario: Healthy
- WHEN /health is requested
- THEN it returns 200
`;

const NO_SCENARIO_SPEC = `## ADDED Requirements

### Requirement: Greeting
The system SHALL greet a user by name.
`;

const TASKS = `# Tasks

## 1. Greeting
- [ ] 1.1 Add greet function with tests
- [ ] 1.2 Wire route

## 2. Health
- [ ] 2.1 Add health endpoint with tests
`;

let root: string;
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

function writeChange(name: string, spec: string, tasks = TASKS): void {
  const dir = path.join(root, 'openspec', 'changes', name);
  fs.mkdirSync(path.join(dir, 'specs', 'greeting'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Proposal: Greeting\n\n## Intent\nSay hello.\n');
  fs.writeFileSync(path.join(dir, 'design.md'), '# Design\n');
  fs.writeFileSync(path.join(dir, 'tasks.md'), tasks);
  fs.writeFileSync(path.join(dir, 'specs', 'greeting', 'spec.md'), spec);
}

class FakeAgent implements Agent {
  requests: AgentRequest[] = [];
  specDrafts: string[];
  constructor(specDrafts: string[] = [GOOD_SPEC]) {
    this.specDrafts = specDrafts;
  }
  async run(req: AgentRequest): Promise<AgentResult> {
    this.requests.push(req);
    const base = { costUsd: 0.1, isError: false, sessionId: 'sess' };
    const specCalls = this.requests.filter((r) => r.role === 'spec').length;
    switch (req.role) {
      case 'spec':
        writeChange('add-greeting', this.specDrafts[Math.min(specCalls - 1, this.specDrafts.length - 1)]!);
        return { ...base, text: '', structured: { name: 'add-greeting', summary: 'Greets people', assumptions: ['English only'], openQuestions: ['Localise?'] } };
      case 'intake':
        return {
          ...base,
          text: '',
          // Deliberately incomplete: S3 and group 2 are left for the factory to assign
          structured: { items: [{ title: 'Greeting', description: 'd', taskGroups: [1], scenarioIds: ['S1', 'S2', 'S99'] }, { title: 'Health', description: 'd', taskGroups: [], scenarioIds: [], dependsOn: [0] }] },
        };
      case 'plan':
        return { ...base, text: 'plan' };
      case 'build':
        fs.writeFileSync(path.join(req.cwd, 'test.js'), 'process.exit(0);\n');
        return { ...base, text: 'built' };
      default:
        return { ...base, text: '', structured: { verdict: 'pass', summary: 'ok', criteria: [], issues: [] } };
    }
  }
}

class FakeCli implements OpenSpecCli {
  archived: string[] = [];
  present: boolean;
  constructor(present = true) {
    this.present = present;
  }
  async isAvailable() {
    return this.present;
  }
  async validate() {
    return { ok: true, problems: [], output: '' };
  }
  async archive(_root: string, name: string) {
    this.archived.push(name);
    return { ok: true, problems: [], output: '' };
  }
}

function makeCtx(agent: Agent, cli: OpenSpecCli, autonomy: 'manual' | 'auto-on-green' = 'auto-on-green'): Ctx {
  return {
    paths: makePaths(root),
    agent,
    openspec: cli,
    log: () => {},
    config: { ...DEFAULT_CONFIG, autonomy, setupCommand: null, gates: [{ name: 'test', command: 'node test.js', timeoutSec: 30 }] },
  };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-spec-')));
  git(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, '.gitignore'), '.factory/\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  ensureDirs(makePaths(root));
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('openspec parsing and validation', () => {
  it('parses delta specs and tasks', () => {
    writeChange('c', GOOD_SPEC);
    const change = parseChange(root, 'c');
    expect(change.requirements.map((r) => `${r.kind}:${r.name}:${r.scenarios.length}`)).toEqual(['ADDED:Greeting:2', 'ADDED:Health:1']);
    expect(change.requirements[0]!.capability).toBe('greeting');
    expect(change.requirements[0]!.scenarios[0]!.text).toContain('Hello, Ada');
    expect(change.taskGroups.map((g) => [g.index, g.title, g.tasks.length])).toEqual([[1, 'Greeting', 2], [2, 'Health', 1]]);
    expect(validateStructure(change)).toEqual([]);
  });

  it('reports structural problems the author can act on', () => {
    writeChange('bad', NO_SCENARIO_SPEC, '# Tasks\n');
    const problems = validateStructure(parseChange(root, 'bad'));
    expect(problems.join('\n')).toContain('has no "#### Scenario:"');
    expect(problems.join('\n')).toContain('tasks.md');
  });

  it('ticks only the requested task groups', () => {
    const f = path.join(root, 'tasks.md');
    fs.writeFileSync(f, TASKS);
    expect(tickTaskGroups(f, [2])).toBe(1);
    const groups = parseTasks(fs.readFileSync(f, 'utf8'));
    expect(groups.map((g) => g.tasks.map((t) => t.done))).toEqual([[false, false], [true]]);
  });
});

describe('spec-driven flow', () => {
  it('sends validation problems back to the spec author', async () => {
    const agent = new FakeAgent([NO_SCENARIO_SPEC, GOOD_SPEC]);
    const state = await draftSpec(makeCtx(agent, new FakeCli(false)), 'greet people');
    expect(state.status).toBe('draft');
    const retry = agent.requests.filter((r) => r.role === 'spec')[1]!;
    expect(retry.prompt).toContain('has no "#### Scenario:"');
    expect(retry.resumeSessionId).toBe('sess');
    expect(state.assumptions).toEqual(['English only']);
  });

  it('leaves an invalid draft for the human when the author cannot fix it', async () => {
    const ctx = makeCtx(new FakeAgent([NO_SCENARIO_SPEC]), new FakeCli(false));
    const state = await draftSpec(ctx, 'greet people');
    expect(state.status).toBe('invalid');
    await expect(approveSpec(ctx, state.name)).rejects.toThrow('does not validate');
  });

  it('approves a draft: commits it and queues items whose criteria are the spec scenarios', async () => {
    const ctx = makeCtx(new FakeAgent(), new FakeCli(false));
    const { name } = await draftSpec(ctx, 'greet people');
    const items = await approveSpec(ctx, name);

    expect(git(root, 'log', '--format=%s', '-1').trim()).toBe(`spec: ${name}`);
    expect(git(root, 'ls-files', `openspec/changes/${name}/proposal.md`).trim()).not.toBe('');
    expect(items).toHaveLength(2);
    expect(items[0]!.specChange).toBe(name);
    expect(items[0]!.taskGroups).toEqual([1]);
    expect(items[0]!.acceptanceCriteria).toHaveLength(2);
    expect(items[0]!.acceptanceCriteria[0]).toContain('Hello, Ada');
    // The unassigned scenario and task group went to the last item; the made-up id was ignored
    expect(items[1]!.taskGroups).toEqual([2]);
    expect(items[1]!.acceptanceCriteria[0]).toContain('returns 200');
    expect(items[1]!.dependsOn).toEqual([items[0]!.id]);
    expect(loadSpec(ctx, name).status).toBe('approved');
  });

  it('passes human feedback to a revision', async () => {
    const agent = new FakeAgent();
    const ctx = makeCtx(agent, new FakeCli(false));
    const { name } = await draftSpec(ctx, 'greet people');
    await reviseSpec(ctx, name, 'also support French');
    expect(agent.requests.filter((r) => r.role === 'spec').at(-1)!.prompt).toContain('also support French');
  });

  it('builds every item, ticks tasks, and archives the change once all items are merged', async () => {
    const cli = new FakeCli();
    const agent = new FakeAgent();
    const ctx = makeCtx(agent, cli);
    const { name } = await draftSpec(ctx, 'greet people');
    await approveSpec(ctx, name);
    await work(ctx);

    expect(listItems(ctx.paths).map((i) => i.status)).toEqual(['merged', 'merged']);
    expect(cli.archived).toEqual([name]);
    expect(loadSpec(ctx, name).status).toBe('archived');
    const tasks = fs.readFileSync(path.join(root, 'openspec/changes', name, 'tasks.md'), 'utf8');
    expect(parseTasks(tasks).flatMap((g) => g.tasks.map((t) => t.done))).toEqual([true, true, true]);
    const buildPrompt = agent.requests.find((r) => r.role === 'build')!.prompt;
    expect(buildPrompt).toContain(`openspec/changes/${name}/`);
    expect(buildPrompt).toContain('Hello, Ada');
  });

  it('does not archive while items are unmerged or when the CLI is missing', async () => {
    const cli = new FakeCli(false);
    const ctx = makeCtx(new FakeAgent(), cli, 'manual');
    const { name } = await draftSpec(ctx, 'greet people');
    await approveSpec(ctx, name);
    await work(ctx);
    expect(listItems(ctx.paths).map((i) => i.status)).toEqual(['ready-for-review', 'queued']);
    expect(cli.archived).toEqual([]);
  });
});
