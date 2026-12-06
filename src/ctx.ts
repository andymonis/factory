import fs from 'node:fs';
import type { Agent, AgentResult } from './agents/types.ts';
import type { FactoryConfig, Role } from './config.ts';
import type { Paths } from './paths.ts';
import { loadItem, saveItem } from './queue.ts';
import { emit, recordSpend, spendToday } from './runlog.ts';
import type { OpenSpecCli } from './openspec.ts';
import { systemPrompt } from './rules.ts';

export interface Ctx {
  paths: Paths;
  config: FactoryConfig;
  agent: Agent;
  log: (msg: string) => void;
  /** The openspec CLI (optional tool). Defaults to config.spec.bin when not provided. */
  openspec?: OpenSpecCli;
}

export class StopError extends Error {}

export class BudgetError extends Error {
  scope: 'item' | 'day';
  constructor(scope: 'item' | 'day', message: string) {
    super(message);
    this.scope = scope;
  }
}

export function checkStop(ctx: Ctx): void {
  if (fs.existsSync(ctx.paths.stop)) throw new StopError('STOP file present');
}

export interface AskOptions {
  itemId: string | null;
  role: Role;
  prompt: string;
  cwd: string;
  jsonSchema?: object;
  resumeSessionId?: string;
}

/** Single choke point for agent calls: enforces stop + budgets, applies role config, records spend. */
export async function ask(ctx: Ctx, opts: AskOptions): Promise<AgentResult> {
  checkStop(ctx);
  const { budgets } = ctx.config;
  if (spendToday(ctx.paths) >= budgets.perDayUsd) {
    throw new BudgetError('day', `Daily budget of $${budgets.perDayUsd} reached`);
  }
  if (opts.itemId && loadItem(ctx.paths, opts.itemId).costUsd >= budgets.perItemUsd) {
    throw new BudgetError('item', `Item budget of $${budgets.perItemUsd} reached`);
  }
  const role = ctx.config.roles[opts.role];
  const result = await ctx.agent.run({
    role: opts.role,
    prompt: opts.prompt,
    cwd: opts.cwd,
    systemPrompt: systemPrompt(ctx.paths, opts.role),
    allowedTools: role.allowedTools,
    ...(role.disallowedTools && { disallowedTools: role.disallowedTools }),
    ...(role.permissionMode && { permissionMode: role.permissionMode }),
    ...(role.model && { model: role.model }),
    ...(role.maxBudgetUsd && { maxBudgetUsd: role.maxBudgetUsd }),
    ...(opts.jsonSchema && { jsonSchema: opts.jsonSchema }),
    ...(opts.resumeSessionId && { resumeSessionId: opts.resumeSessionId }),
  });
  recordSpend(ctx.paths, opts.itemId, opts.role, result.costUsd);
  if (opts.itemId) {
    const item = loadItem(ctx.paths, opts.itemId);
    item.costUsd += result.costUsd;
    saveItem(ctx.paths, item);
    emit(ctx.paths, opts.itemId, 'agent', { role: opts.role, costUsd: result.costUsd, isError: result.isError });
  }
  if (result.isError) throw new Error(`${opts.role} agent failed: ${result.text}`);
  return result;
}
