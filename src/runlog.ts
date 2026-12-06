import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from './paths.ts';

export function runDir(paths: Paths, itemId: string): string {
  const dir = path.join(paths.runs, itemId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Append a structured event to the item's run log. */
export function emit(paths: Paths, itemId: string, type: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), type, ...data });
  fs.appendFileSync(path.join(runDir(paths, itemId), 'events.jsonl'), line + '\n');
}

export interface RunEvent {
  ts: string;
  type: string;
  [key: string]: unknown;
}

export function readEvents(paths: Paths, itemId: string): RunEvent[] {
  const f = path.join(paths.runs, itemId, 'events.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RunEvent);
}

export function writeArtifact(paths: Paths, itemId: string, name: string, content: string): void {
  fs.writeFileSync(path.join(runDir(paths, itemId), name), content);
}

export function readArtifact(paths: Paths, itemId: string, name: string): string | undefined {
  const f = path.join(runDir(paths, itemId), name);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined;
}

export function recordSpend(paths: Paths, itemId: string | null, role: string, costUsd: number): void {
  fs.mkdirSync(paths.dir, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), itemId, role, costUsd });
  fs.appendFileSync(paths.ledger, line + '\n');
}

export function spendToday(paths: Paths): number {
  if (!fs.existsSync(paths.ledger)) return 0;
  const today = new Date().toDateString();
  return fs
    .readFileSync(paths.ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { ts: string; costUsd: number })
    .filter((e) => new Date(e.ts).toDateString() === today)
    .reduce((sum, e) => sum + e.costUsd, 0);
}
