import fs from 'node:fs';
import path from 'node:path';
import { ask, type Ctx } from '../ctx.ts';
import type { WorkItem } from '../queue.ts';

function specSection(ctx: Ctx, item: WorkItem): string {
  if (!item.specChange) return '';
  const dir = `openspec/changes/${item.specChange}`;
  const proposal = path.join(ctx.paths.root, dir, 'proposal.md');
  const intent = fs.existsSync(proposal) ? fs.readFileSync(proposal, 'utf8').slice(0, 2500) : '';
  const groups = item.taskGroups?.length ? ` Your task groups in tasks.md: ${item.taskGroups.join(', ')}.` : '';
  return `\n\n## Spec\nThis item implements part of the OpenSpec change in \`${dir}/\`. Read design.md and the delta specs under specs/ before starting; the spec is the source of truth for behaviour.${groups}${intent ? `\n\n${intent}` : ''}`;
}

export function describeItem(ctx: Ctx, item: WorkItem): string {
  const criteria = item.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n');
  return `# ${item.id}: ${item.title}\n\n${item.description}\n\n## Acceptance criteria\n${criteria}${specSection(ctx, item)}`;
}

export async function plan(ctx: Ctx, item: WorkItem, cwd: string): Promise<string> {
  const result = await ask(ctx, {
    itemId: item.id,
    role: 'plan',
    cwd,
    prompt: `${describeItem(ctx, item)}\n\nWrite the implementation plan for this work item.`,
  });
  return result.text;
}
