import fs from 'node:fs';
import type { Paths } from './paths.ts';

export type Role = 'spec' | 'intake' | 'plan' | 'build' | 'review' | 'retro';

export interface GateConfig {
  name: string;
  command: string;
  timeoutSec?: number;
}

export interface RoleConfig {
  allowedTools: string[];
  disallowedTools?: string[];
  permissionMode?: string;
  model?: string;
  maxBudgetUsd?: number;
}

export interface AppConfig {
  startCommand: string;
  /** Must return 2xx/3xx when the app is healthy */
  healthUrl: string;
  /** Run in the base checkout after install and before start */
  buildCommand?: string;
  /** Run against the live app with APP_URL set; non-zero exit is a problem */
  smokeCommand?: string;
  startupTimeoutSec?: number;
  checkIntervalSec?: number;
  /** Regexes; app output lines matching any are treated as production errors */
  errorPatterns?: string[];
  env?: Record<string, string>;
}

export interface LearningConfig {
  /** Run the retrospective after this many newly finished items (0 disables automatic retros) */
  retroEveryItems: number;
  /** false: proposals wait for `factory rules approve`. true: the factory adopts them immediately. */
  autoApprove: boolean;
  maxProposalsPerRetro: number;
}

export interface SpecConfig {
  /** `factory run` drafts an OpenSpec change first. false: `run` decomposes the requirement directly. */
  enabled: boolean;
  /** false: a drafted change waits for `factory spec approve`. true: approved and queued immediately. */
  autoApprove: boolean;
  /** Archive the change (merging its deltas into openspec/specs) once all its items are merged. Needs the openspec CLI. */
  archiveOnComplete: boolean;
  /** Times the spec agent may fix a change that fails validation */
  maxRevisions: number;
  /** The openspec CLI binary. Optional: without it only the built-in validation runs and archiving is skipped. */
  bin: string;
}

export interface FactoryConfig {
  backend: 'claude';
  baseBranch: string;
  maxIterations: number;
  agentTimeoutSec: number;
  /** Run in each new worktree (only if package.json exists) */
  setupCommand: string | null;
  /** manual: you approve every item. auto-on-green: merge when all gates pass and the diff is small. */
  autonomy: 'manual' | 'auto-on-green';
  autoMergeMaxChangedLines: number;
  budgets: { perItemUsd: number; perDayUsd: number };
  gates: GateConfig[];
  /** The live app the factory runs and watches (outer loop). null disables it. */
  app: AppConfig | null;
  learning: LearningConfig;
  spec: SpecConfig;
  roles: Record<Role, RoleConfig>;
}

const readOnly = ['Read', 'Grep', 'Glob'];
const readOnlyDeny = ['Edit', 'Write', 'NotebookEdit'];

export const DEFAULT_CONFIG: FactoryConfig = {
  backend: 'claude',
  baseBranch: 'main',
  maxIterations: 4,
  agentTimeoutSec: 1200,
  setupCommand: 'npm install --no-audit --no-fund',
  autonomy: 'manual',
  autoMergeMaxChangedLines: 400,
  budgets: { perItemUsd: 8, perDayUsd: 40 },
  gates: [
    { name: 'build', command: 'npm run build --if-present', timeoutSec: 300 },
    { name: 'lint', command: 'npm run lint --if-present', timeoutSec: 300 },
    { name: 'test', command: 'npm test --if-present', timeoutSec: 600 },
  ],
  app: null,
  learning: { retroEveryItems: 3, autoApprove: false, maxProposalsPerRetro: 3 },
  spec: { enabled: true, autoApprove: false, archiveOnComplete: true, maxRevisions: 3, bin: 'openspec' },
  roles: {
    spec: {
      allowedTools: [...readOnly, 'Write(openspec/changes/**)', 'Edit(openspec/changes/**)'],
      disallowedTools: ['Bash'],
    },
    intake: { allowedTools: readOnly, disallowedTools: [...readOnlyDeny, 'Bash'] },
    plan: { allowedTools: readOnly, disallowedTools: [...readOnlyDeny, 'Bash'] },
    build: {
      permissionMode: 'acceptEdits',
      allowedTools: [
        'Read',
        'Edit',
        'Write',
        'Glob',
        'Grep',
        'Bash(npm:*)',
        'Bash(npx:*)',
        'Bash(node:*)',
        'Bash(mkdir:*)',
        'Bash(ls:*)',
        'Bash(git status:*)',
        'Bash(git diff:*)',
      ],
    },
    review: {
      allowedTools: [...readOnly, 'Bash(git diff:*)', 'Bash(git log:*)'],
      disallowedTools: readOnlyDeny,
    },
    retro: { allowedTools: readOnly, disallowedTools: [...readOnlyDeny, 'Bash'] },
  },
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, override: unknown): T {
  if (!isObject(base) || !isObject(override)) return (override ?? base) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = merge(out[k], v);
  return out as T;
}

export function loadConfig(paths: Paths): FactoryConfig {
  if (!fs.existsSync(paths.config)) return DEFAULT_CONFIG;
  return merge(DEFAULT_CONFIG, JSON.parse(fs.readFileSync(paths.config, 'utf8')));
}
