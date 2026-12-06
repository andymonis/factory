import { ask, type Ctx } from '../ctx.ts';
import type { Change } from '../openspec.ts';
import { createItem, type WorkItem } from '../queue.ts';

interface IntakeItem {
  title: string;
  description: string;
  acceptanceCriteria: string[];
  dependsOn?: number[];
  priority?: number;
}

interface IntakeResult {
  summary: string;
  items: IntakeItem[];
}

const SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          acceptanceCriteria: { type: 'array', minItems: 1, items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'integer' } },
          priority: { type: 'integer', description: '1 (highest) to 9' },
        },
        required: ['title', 'description', 'acceptanceCriteria'],
      },
    },
  },
  required: ['summary', 'items'],
};

/** Decompose a raw requirement into queued work items. */
export async function intake(ctx: Ctx, requirement: string, source: WorkItem['source'] = 'idea'): Promise<WorkItem[]> {
  const result = await ask(ctx, {
    itemId: null,
    role: 'intake',
    cwd: ctx.paths.root,
    jsonSchema: SCHEMA,
    prompt: `Requirement:\n\n${requirement}\n\nDecompose this into work items.`,
  });
  const parsed = result.structured as IntakeResult | undefined;
  if (!parsed?.items?.length) throw new Error('Intake agent returned no work items');

  const created: WorkItem[] = [];
  parsed.items.forEach((it, index) => {
    // Only backward references are valid; this also rules out dependency cycles
    const dependsOn = (it.dependsOn ?? []).filter((d) => d >= 0 && d < index).map((d) => created[d]!.id);
    created.push(
      createItem(ctx.paths, {
        title: it.title,
        description: it.description,
        acceptanceCriteria: it.acceptanceCriteria,
        dependsOn,
        priority: it.priority ?? 5,
        source: source === 'idea' && parsed.items.length > 1 ? 'decomposed' : source,
      }),
    );
  });
  return created;
}

interface ChangeItem {
  title: string;
  description: string;
  taskGroups: number[];
  scenarioIds?: string[];
  dependsOn?: number[];
  priority?: number;
}

const CHANGE_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          taskGroups: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the tasks.md groups this item implements' },
          scenarioIds: { type: 'array', items: { type: 'string' }, description: 'Ids (S1, S2...) of the scenarios this item must satisfy' },
          dependsOn: { type: 'array', items: { type: 'integer' } },
          priority: { type: 'integer' },
        },
        required: ['title', 'description', 'taskGroups', 'scenarioIds'],
      },
    },
  },
  required: ['items'],
};

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Split an approved OpenSpec change into work items. Each item implements whole task groups, and its acceptance
 * criteria are the spec's scenarios, so the reviewer later checks the code against the spec itself.
 */
export async function intakeFromChange(ctx: Ctx, change: Change, summary: string): Promise<WorkItem[]> {
  const scenarios = change.requirements
    .filter((r) => r.kind === 'ADDED' || r.kind === 'MODIFIED')
    .flatMap((r) => r.scenarios.map((s) => ({ req: r, scenario: s })))
    .map((x, i) => ({ id: `S${i + 1}`, ...x }));
  const groups = change.taskGroups;

  const result = await ask(ctx, {
    itemId: null,
    role: 'intake',
    cwd: ctx.paths.root,
    jsonSchema: CHANGE_SCHEMA,
    prompt: [
      `Decompose the approved OpenSpec change "${change.name}" into work items. Summary: ${summary}`,
      `## proposal.md\n${change.proposal.slice(0, 4000)}`,
      `## Task groups (from tasks.md)\n${groups.map((g) => `${g.index}. ${g.title}: ${g.tasks.map((t) => t.text).join('; ')}`).join('\n')}`,
      `## Scenarios\n${scenarios.map((s) => `${s.id} [${s.req.capability}] ${s.req.name} / ${s.scenario.name}: ${oneLine(s.scenario.text)}`).join('\n')}`,
      'Each item implements one or more WHOLE task groups, in order, and lists the scenarios it must satisfy. Every task group and every scenario must be assigned to exactly one item. Keep items small (under about 400 changed lines) and list the 0-based indices of earlier items each depends on.',
    ].join('\n\n'),
  });
  const parsed = (result.structured as { items?: ChangeItem[] } | undefined)?.items;
  if (!parsed?.length) throw new Error('Intake agent returned no work items');

  // Make assignment complete and exclusive regardless of what the agent returned
  const validGroups = new Set(groups.map((g) => g.index));
  const validScenarios = new Set(scenarios.map((s) => s.id));
  const claimedGroups = new Set<number>();
  const claimedScenarios = new Set<string>();
  const assigned = parsed.map((it) => ({
    ...it,
    taskGroups: [...new Set(it.taskGroups.filter((g) => validGroups.has(g) && !claimedGroups.has(g)))],
    scenarioIds: [...new Set((it.scenarioIds ?? []).filter((s) => validScenarios.has(s) && !claimedScenarios.has(s)))],
  }));
  for (const it of assigned) {
    it.taskGroups.forEach((g) => claimedGroups.add(g));
    it.scenarioIds.forEach((s) => claimedScenarios.add(s));
  }
  const last = assigned[assigned.length - 1]!;
  last.taskGroups.push(...groups.map((g) => g.index).filter((g) => !claimedGroups.has(g)));
  last.scenarioIds.push(...scenarios.map((s) => s.id).filter((s) => !claimedScenarios.has(s)));

  const created: WorkItem[] = [];
  assigned.forEach((it, index) => {
    const criteria = it.scenarioIds.map((id) => {
      const s = scenarios.find((x) => x.id === id)!;
      return `[${s.req.capability}] Requirement "${s.req.name}", scenario "${s.scenario.name}": ${oneLine(s.scenario.text)}`;
    });
    if (!criteria.length) {
      for (const g of groups.filter((x) => it.taskGroups.includes(x.index))) criteria.push(...g.tasks.map((t) => t.text));
    }
    const dependsOn = (it.dependsOn ?? []).filter((d) => d >= 0 && d < index).map((d) => created[d]!.id);
    created.push(
      createItem(ctx.paths, {
        title: it.title,
        description: it.description,
        acceptanceCriteria: criteria.length ? criteria : [it.title],
        dependsOn,
        priority: it.priority ?? 5,
        source: 'decomposed',
        specChange: change.name,
        taskGroups: it.taskGroups.sort((a, b) => a - b),
      }),
    );
  });
  return created;
}
