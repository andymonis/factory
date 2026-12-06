import fs from 'node:fs';
import path from 'node:path';
import { ask, StopError, type Ctx } from './ctx.ts';
import type { Paths } from './paths.ts';
import { listItems, type WorkItem } from './queue.ts';
import { loadRules } from './rules.ts';
import { readEvents } from './runlog.ts';

export interface Proposal {
  id: string;
  title: string;
  rule: string;
  rationale: string;
  evidence: string[];
  status: 'proposed' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt?: string;
}

interface RetroState {
  analysed: string[];
}

const SCHEMA = {
  type: 'object',
  properties: {
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          rule: { type: 'string', description: 'One or two imperative sentences' },
          rationale: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Work item ids showing the pattern' },
        },
        required: ['title', 'rule', 'rationale', 'evidence'],
      },
    },
  },
  required: ['proposals'],
};

function readState(paths: Paths): RetroState {
  return fs.existsSync(paths.retroState)
    ? (JSON.parse(fs.readFileSync(paths.retroState, 'utf8')) as RetroState)
    : { analysed: [] };
}

function trim(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '\n...[truncated]' : text;
}

/** Everything the retro agent needs to know about why an item needed rework; undefined if it went smoothly. */
export function evidenceFor(paths: Paths, item: WorkItem): string | undefined {
  const events = readEvents(paths, item.id);
  const parts: string[] = [];
  const dir = path.join(paths.runs, item.id);
  const reports = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /^attempt-\d+-validation\.md$/.test(f)).sort()
    : [];
  for (const f of reports) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    if (text.trim() !== 'PASSED') parts.push(`Validation failure (${f}):\n${trim(text, 1800)}`);
  }
  for (const e of events) {
    if (e.type === 'human-feedback') parts.push(`Human rejected the change: ${String(e.feedback)}`);
  }
  if (item.specChange) parts.push(`Implements spec change "${item.specChange}" (a recurring failure may mean the spec is vague or incomplete).`);
  if (item.source === 'production') parts.push('This item is itself a production incident (an escape from earlier work).');
  if (item.status === 'needs-human') parts.push(`Item got stuck: ${item.notes.at(-1) ?? ''}`);
  if (!parts.length) return undefined;
  return `## ${item.id}: ${item.title}\nSource: ${item.source}${item.parentId ? ` (caused by ${item.parentId})` : ''}\n\n${parts.join('\n\n')}`;
}

export function listProposals(paths: Paths): Proposal[] {
  if (!fs.existsSync(paths.proposals)) return [];
  return fs
    .readdirSync(paths.proposals)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(paths.proposals, f), 'utf8')) as Proposal);
}

function saveProposal(paths: Paths, p: Proposal): void {
  fs.mkdirSync(paths.proposals, { recursive: true });
  fs.writeFileSync(path.join(paths.proposals, `${p.id}.json`), JSON.stringify(p, null, 2) + '\n');
}

function ruleFile(paths: Paths, id: string): string {
  return path.join(paths.rules, `10-learned-${id}.md`);
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Items that finished since the last retro. */
export function pendingItems(paths: Paths): WorkItem[] {
  const done = new Set(readState(paths).analysed);
  return listItems(paths).filter(
    (i) => ['merged', 'ready-for-review', 'needs-human'].includes(i.status) && !done.has(i.id),
  );
}

export async function retro(ctx: Ctx): Promise<Proposal[]> {
  const { paths, config } = ctx;
  const pending = pendingItems(paths);
  const evidence = pending.map((i) => evidenceFor(paths, i)).filter((e): e is string => Boolean(e));
  const markDone = () =>
    fs.writeFileSync(paths.retroState, JSON.stringify({ analysed: [...readState(paths).analysed, ...pending.map((i) => i.id)] }));
  if (!evidence.length) {
    markDone();
    return [];
  }

  const existing = loadRules(paths);
  const open = listProposals(paths).filter((p) => p.status !== 'approved');
  const result = await ask(ctx, {
    itemId: null,
    role: 'retro',
    cwd: paths.root,
    jsonSchema: SCHEMA,
    prompt: `# Existing rules (do not duplicate)\n${existing || '(none)'}\n\n# Rules already proposed or rejected (do not repeat)\n${open.map((p) => `- ${p.rule}`).join('\n') || '(none)'}\n\n# Evidence from ${evidence.length} item(s) that needed rework\n\n${evidence.join('\n\n---\n\n')}\n\nPropose at most ${config.learning.maxProposalsPerRetro} rules.`,
  });
  const raw = (result.structured as { proposals?: Omit<Proposal, 'id' | 'status' | 'createdAt'>[] } | undefined)?.proposals ?? [];

  const known = new Set([...listProposals(paths).map((p) => norm(p.rule)), ...existing.split('\n').map(norm)]);
  const all = listProposals(paths);
  let next = Math.max(0, ...all.map((p) => Number(p.id.replace(/^R-/, '')))) + 1;
  const created: Proposal[] = [];
  for (const r of raw.slice(0, config.learning.maxProposalsPerRetro)) {
    const rule = r.rule?.trim();
    if (!rule || rule.length > 600 || known.has(norm(rule))) continue;
    known.add(norm(rule));
    const proposal: Proposal = {
      id: `R-${String(next++).padStart(3, '0')}`,
      title: r.title,
      rule,
      rationale: r.rationale,
      evidence: r.evidence ?? [],
      status: 'proposed',
      createdAt: new Date().toISOString(),
    };
    saveProposal(paths, proposal);
    created.push(proposal);
    ctx.log(`[${proposal.id}] proposed rule: ${rule}`);
  }
  markDone();
  if (config.learning.autoApprove) for (const p of created) approveProposal(ctx, p.id);
  return created;
}

export function approveProposal(ctx: Ctx, id: string): Proposal {
  const p = listProposals(ctx.paths).find((x) => x.id === id);
  if (!p) throw new Error(`No such rule proposal: ${id}`);
  if (p.status === 'approved') return p;
  p.status = 'approved';
  p.decidedAt = new Date().toISOString();
  saveProposal(ctx.paths, p);
  fs.mkdirSync(ctx.paths.rules, { recursive: true });
  const body = `## ${p.title}\n\n${p.rule}\n\n<!-- ${p.id}: learned from ${p.evidence.join(', ') || 'retrospective'}. ${p.rationale.replace(/-->/g, '')} -->\n`;
  fs.writeFileSync(ruleFile(ctx.paths, p.id), body);
  ctx.log(`[${p.id}] rule adopted: .factory/rules/${path.basename(ruleFile(ctx.paths, p.id))}`);
  return p;
}

/** Reject a pending proposal, or revert an adopted rule (the rule file is removed). */
export function rejectProposal(ctx: Ctx, id: string): Proposal {
  const p = listProposals(ctx.paths).find((x) => x.id === id);
  if (!p) throw new Error(`No such rule proposal: ${id}`);
  fs.rmSync(ruleFile(ctx.paths, id), { force: true });
  p.status = 'rejected';
  p.decidedAt = new Date().toISOString();
  saveProposal(ctx.paths, p);
  return p;
}

/** Called by the worker after each item: runs a retro once enough items have finished. */
export async function maybeRetro(ctx: Ctx): Promise<void> {
  const every = ctx.config.learning.retroEveryItems;
  if (!every || pendingItems(ctx.paths).length < every) return;
  try {
    await retro(ctx);
  } catch (err) {
    if (err instanceof StopError) throw err;
    ctx.log(`Retrospective skipped: ${err instanceof Error ? err.message : err}`);
  }
}
