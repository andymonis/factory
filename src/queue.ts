import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from './paths.ts';

export type Status =
  | 'queued'
  | 'planning'
  | 'building'
  | 'validating'
  | 'ready-for-review'
  | 'merged'
  | 'needs-human'
  | 'rejected';

export const IN_FLIGHT: Status[] = ['planning', 'building', 'validating'];

export interface WorkItem {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  source: 'idea' | 'production' | 'decomposed';
  parentId?: string;
  /** Dedupes production incidents: one open item per distinct problem */
  fingerprint?: string;
  /** OpenSpec change this item implements, and which task groups (1-based) of its tasks.md */
  specChange?: string;
  taskGroups?: number[];
  dependsOn: string[];
  priority: number;
  status: Status;
  attempts: number;
  costUsd: number;
  branch?: string;
  humanFeedback?: string;
  notes: string[];
  createdAt: string;
  updatedAt: string;
}

export type NewItem = Pick<WorkItem, 'title' | 'description'> &
  Partial<Pick<WorkItem, 'acceptanceCriteria' | 'source' | 'parentId' | 'fingerprint' | 'specChange' | 'taskGroups' | 'dependsOn' | 'priority'>>;

function file(paths: Paths, id: string): string {
  return path.join(paths.queue, `${id}.json`);
}

export function listItems(paths: Paths): WorkItem[] {
  if (!fs.existsSync(paths.queue)) return [];
  return fs
    .readdirSync(paths.queue)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(paths.queue, f), 'utf8')) as WorkItem);
}

export function loadItem(paths: Paths, id: string): WorkItem {
  const f = file(paths, id);
  if (!fs.existsSync(f)) throw new Error(`No such work item: ${id}`);
  return JSON.parse(fs.readFileSync(f, 'utf8')) as WorkItem;
}

export function saveItem(paths: Paths, item: WorkItem): void {
  item.updatedAt = new Date().toISOString();
  fs.mkdirSync(paths.queue, { recursive: true });
  fs.writeFileSync(file(paths, item.id), JSON.stringify(item, null, 2) + '\n');
}

export function createItem(paths: Paths, input: NewItem): WorkItem {
  const nums = listItems(paths).map((i) => Number(i.id.replace(/^F-/, '')));
  const id = `F-${String(Math.max(0, ...nums) + 1).padStart(3, '0')}`;
  const now = new Date().toISOString();
  const item: WorkItem = {
    id,
    title: input.title,
    description: input.description,
    acceptanceCriteria: input.acceptanceCriteria ?? [],
    source: input.source ?? 'idea',
    dependsOn: input.dependsOn ?? [],
    priority: input.priority ?? 5,
    status: 'queued',
    attempts: 0,
    costUsd: 0,
    notes: [],
    createdAt: now,
    updatedAt: now,
  };
  if (input.parentId) item.parentId = input.parentId;
  if (input.fingerprint) item.fingerprint = input.fingerprint;
  if (input.specChange) item.specChange = input.specChange;
  if (input.taskGroups?.length) item.taskGroups = input.taskGroups;
  saveItem(paths, item);
  return item;
}

/** Highest priority (lowest number) queued item whose dependencies are all merged. */
export function nextQueued(paths: Paths): WorkItem | undefined {
  const items = listItems(paths);
  const merged = new Set(items.filter((i) => i.status === 'merged').map((i) => i.id));
  return items
    .filter((i) => i.status === 'queued' && i.dependsOn.every((d) => merged.has(d)))
    .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))[0];
}

/** Items left mid-flight by a crash or kill go back to the queue. */
export function recoverStale(paths: Paths): void {
  for (const item of listItems(paths)) {
    if (IN_FLIGHT.includes(item.status)) {
      item.status = 'queued';
      saveItem(paths, item);
    }
  }
}
