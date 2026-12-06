import type { Paths } from './paths.ts';
import { listItems, type WorkItem } from './queue.ts';
import { readEvents } from './runlog.ts';

export interface ItemStats {
  id: string;
  createdAt: string;
  iterations: number;
  firstPass: boolean;
  humanRejections: number;
  costUsd: number;
  escaped: boolean;
}

export interface Summary {
  items: number;
  /** Fraction of items whose first build passed validation with no human rework */
  firstPassRate: number;
  avgIterations: number;
  avgCostUsd: number;
  /** Fraction of items that later led to a production incident */
  escapeRate: number;
  humanRejections: number;
}

const FINISHED = new Set(['merged', 'ready-for-review', 'needs-human']);

export function itemStats(paths: Paths, items: WorkItem[] = listItems(paths)): ItemStats[] {
  const escapedParents = new Set(items.filter((i) => i.source === 'production' && i.parentId).map((i) => i.parentId));
  return items
    .filter((i) => FINISHED.has(i.status))
    .map((i) => {
      const events = readEvents(paths, i.id);
      const iterations = events.filter((e) => e.type === 'iteration');
      const humanRejections = events.filter((e) => e.type === 'human-feedback').length;
      return {
        id: i.id,
        createdAt: i.createdAt,
        iterations: iterations.length,
        firstPass: iterations[0]?.passed === true && humanRejections === 0,
        humanRejections,
        costUsd: i.costUsd,
        escaped: escapedParents.has(i.id),
      };
    });
}

export function summarise(stats: ItemStats[]): Summary | undefined {
  if (!stats.length) return undefined;
  const n = stats.length;
  const sum = (f: (s: ItemStats) => number) => stats.reduce((a, s) => a + f(s), 0);
  return {
    items: n,
    firstPassRate: sum((s) => (s.firstPass ? 1 : 0)) / n,
    avgIterations: sum((s) => s.iterations) / n,
    avgCostUsd: sum((s) => s.costUsd) / n,
    escapeRate: sum((s) => (s.escaped ? 1 : 0)) / n,
    humanRejections: sum((s) => s.humanRejections),
  };
}

/** Items created before vs after a point in time (used to judge whether a rule helped). */
export function splitAt(stats: ItemStats[], iso: string): { before?: Summary; after?: Summary } {
  const before = summarise(stats.filter((s) => s.createdAt < iso));
  const after = summarise(stats.filter((s) => s.createdAt >= iso));
  return { ...(before && { before }), ...(after && { after }) };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function formatSummary(label: string, s: Summary | undefined): string {
  if (!s) return `${label.padEnd(12)} (no finished items)`;
  return `${label.padEnd(12)} ${String(s.items).padStart(3)} items  first-pass ${pct(s.firstPassRate).padStart(4)}  iterations ${s.avgIterations.toFixed(1)}  cost $${s.avgCostUsd.toFixed(2)}/item  escapes ${pct(s.escapeRate)}  rejections ${s.humanRejections}`;
}
