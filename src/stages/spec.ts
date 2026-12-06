import fs from 'node:fs';
import path from 'node:path';
import { ask, type Ctx } from '../ctx.ts';
import { commitPaths } from '../git.ts';
import {
  NAME_RE,
  changeDir,
  createOpenSpecCli,
  listChangeNames,
  parseChange,
  validateStructure,
  type OpenSpecCli,
} from '../openspec.ts';
import type { WorkItem } from '../queue.ts';
import { intakeFromChange } from './intake.ts';

export type SpecStatus = 'draft' | 'invalid' | 'approved' | 'archived';

export interface SpecState {
  name: string;
  idea: string;
  status: SpecStatus;
  summary: string;
  assumptions: string[];
  openQuestions: string[];
  problems: string[];
  itemIds: string[];
  createdAt: string;
  updatedAt: string;
}

interface SpecReply {
  name: string;
  summary: string;
  assumptions?: string[];
  openQuestions?: string[];
}

const SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'kebab-case change name, e.g. add-user-login' },
    summary: { type: 'string', description: 'One or two sentences on what the change delivers' },
    assumptions: { type: 'array', items: { type: 'string' } },
    openQuestions: { type: 'array', items: { type: 'string' } },
  },
  required: ['name', 'summary'],
};

export function cliFor(ctx: Ctx): OpenSpecCli {
  ctx.openspec ??= createOpenSpecCli(ctx.config.spec.bin);
  return ctx.openspec;
}

function stateFile(ctx: Ctx, name: string): string {
  return path.join(ctx.paths.specs, `${name}.json`);
}

export function loadSpec(ctx: Ctx, name: string): SpecState {
  const f = stateFile(ctx, name);
  if (!fs.existsSync(f)) throw new Error(`No such spec: ${name} (see: factory spec list)`);
  return JSON.parse(fs.readFileSync(f, 'utf8')) as SpecState;
}

export function saveSpec(ctx: Ctx, state: SpecState): void {
  state.updatedAt = new Date().toISOString();
  fs.mkdirSync(ctx.paths.specs, { recursive: true });
  fs.writeFileSync(stateFile(ctx, state.name), JSON.stringify(state, null, 2) + '\n');
}

export function listSpecs(ctx: Ctx): SpecState[] {
  if (!fs.existsSync(ctx.paths.specs)) return [];
  return fs
    .readdirSync(ctx.paths.specs)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(ctx.paths.specs, f), 'utf8')) as SpecState);
}

/** Built-in structural checks plus the openspec CLI's strict validation when it is installed. */
export async function validateSpec(ctx: Ctx, name: string): Promise<string[]> {
  const problems = validateStructure(parseChange(ctx.paths.root, name));
  const cli = cliFor(ctx);
  if (await cli.isAvailable()) {
    const result = await cli.validate(ctx.paths.root, name);
    for (const p of result.problems) if (!problems.includes(p)) problems.push(p);
  }
  return problems;
}

/** Validate; while it fails, send the problems back to the spec author (the same send-back loop as build). */
async function refine(ctx: Ctx, state: SpecState, reply: SpecReply, sessionId?: string): Promise<SpecState> {
  let current = reply;
  let session = sessionId;
  let problems = await validateSpec(ctx, state.name);
  for (let n = 1; problems.length && n <= ctx.config.spec.maxRevisions; n++) {
    ctx.log(`[spec ${state.name}] sent back (${problems.length} problem(s))`);
    const result = await ask(ctx, {
      itemId: null,
      role: 'spec',
      cwd: ctx.paths.root,
      jsonSchema: SCHEMA,
      prompt: `Validation of openspec/changes/${state.name}/ FAILED. Fix every problem in the files, then reply again.\n\n${problems.map((p) => `- ${p}`).join('\n')}`,
      ...(session && { resumeSessionId: session }),
    });
    current = (result.structured as SpecReply | undefined) ?? current;
    session = result.sessionId ?? session;
    problems = await validateSpec(ctx, state.name);
  }
  state.summary = current.summary;
  state.assumptions = current.assumptions ?? [];
  state.openQuestions = current.openQuestions ?? [];
  state.problems = problems;
  state.status = problems.length ? 'invalid' : 'draft';
  saveSpec(ctx, state);
  return state;
}

/** Draft a new OpenSpec change from a raw requirement. */
export async function draftSpec(ctx: Ctx, idea: string, wantedName?: string): Promise<SpecState> {
  if (wantedName && !NAME_RE.test(wantedName)) throw new Error(`Invalid change name "${wantedName}" (use kebab-case)`);
  const before = new Set(listChangeNames(ctx.paths.root));
  if (wantedName && before.has(wantedName)) throw new Error(`openspec/changes/${wantedName} already exists`);

  const result = await ask(ctx, {
    itemId: null,
    role: 'spec',
    cwd: ctx.paths.root,
    jsonSchema: SCHEMA,
    prompt: `Requirement:\n\n${idea}\n\nWrite the OpenSpec change for this requirement.\n${
      wantedName ? `Use the change name "${wantedName}".` : 'Choose a short kebab-case change name.'
    } Existing changes (do not reuse these names): ${[...before].join(', ') || 'none'}.`,
  });
  const reply = result.structured as SpecReply | undefined;
  if (!reply?.name || !NAME_RE.test(reply.name)) throw new Error('Spec agent did not return a valid change name');
  if (before.has(reply.name)) throw new Error(`Spec agent reused the existing change name "${reply.name}"`);
  if (!fs.existsSync(changeDir(ctx.paths.root, reply.name))) {
    throw new Error(`Spec agent did not create openspec/changes/${reply.name}/`);
  }
  const now = new Date().toISOString();
  const state: SpecState = {
    name: reply.name,
    idea,
    status: 'draft',
    summary: reply.summary,
    assumptions: [],
    openQuestions: [],
    problems: [],
    itemIds: [],
    createdAt: now,
    updatedAt: now,
  };
  return refine(ctx, state, reply, result.sessionId);
}

/** Revise a draft with human feedback. */
export async function reviseSpec(ctx: Ctx, name: string, feedback: string): Promise<SpecState> {
  const state = loadSpec(ctx, name);
  if (state.status === 'approved' || state.status === 'archived') {
    throw new Error(`${name} is ${state.status}; propose a new change instead`);
  }
  const result = await ask(ctx, {
    itemId: null,
    role: 'spec',
    cwd: ctx.paths.root,
    jsonSchema: SCHEMA,
    prompt: `The OpenSpec change openspec/changes/${name}/ was drafted for this requirement:\n\n${state.idea}\n\nThe human reviewer wants these changes. Edit the existing files (keep the change name "${name}"), then reply.\n\n${feedback}`,
  });
  const reply = (result.structured as SpecReply | undefined) ?? { name, summary: state.summary };
  return refine(ctx, state, { ...reply, name }, result.sessionId);
}

/** Approve a validated change: commit it to the base branch, then decompose it into queued work items. */
export async function approveSpec(ctx: Ctx, name: string): Promise<WorkItem[]> {
  const state = loadSpec(ctx, name);
  if (state.status === 'approved' || state.status === 'archived') throw new Error(`${name} is already ${state.status}`);
  const problems = await validateSpec(ctx, name); // the human may have edited the files since the draft
  if (problems.length) {
    state.problems = problems;
    state.status = 'invalid';
    saveSpec(ctx, state);
    throw new Error(`${name} does not validate:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
  // Worktrees branch from the base branch, so the spec must be committed before any item is built
  await commitPaths(ctx.paths.root, [`openspec/changes/${name}`], `spec: ${name}`);
  const items = await intakeFromChange(ctx, parseChange(ctx.paths.root, name), state.summary || state.idea);
  state.status = 'approved';
  state.problems = [];
  state.itemIds = items.map((i) => i.id);
  saveSpec(ctx, state);
  return items;
}
