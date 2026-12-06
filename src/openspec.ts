import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.ts';

export type DeltaKind = 'ADDED' | 'MODIFIED' | 'REMOVED' | 'RENAMED';

export interface Scenario {
  name: string;
  text: string;
}

export interface Requirement {
  capability: string;
  kind: DeltaKind;
  name: string;
  text: string;
  scenarios: Scenario[];
}

export interface TaskGroup {
  /** 1-based position of the group in tasks.md */
  index: number;
  title: string;
  tasks: { text: string; done: boolean }[];
}

export interface Change {
  name: string;
  dir: string;
  proposal: string;
  design: string;
  tasksMd: string;
  taskGroups: TaskGroup[];
  requirements: Requirement[];
  skipSpecs: boolean;
}

export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function changesDir(root: string): string {
  return path.join(root, 'openspec', 'changes');
}

export function changeDir(root: string, name: string): string {
  return path.join(changesDir(root), name);
}

export function listChangeNames(root: string): string[] {
  const dir = changesDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'archive')
    .map((d) => d.name);
}

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

export function parseTasks(md: string): TaskGroup[] {
  const groups: TaskGroup[] = [];
  let current: TaskGroup | undefined;
  for (const line of md.split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = { index: groups.length + 1, title: heading[1]!.replace(/^\d+(\.\d+)*\.?\s+/, ''), tasks: [] };
      groups.push(current);
      continue;
    }
    const task = /^\s*-\s\[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (!task) continue;
    // Tasks listed before any "##" heading form an implicit first group
    if (!current) {
      current = { index: 1, title: 'Tasks', tasks: [] };
      groups.push(current);
    }
    current.tasks.push({ text: task[2]!, done: task[1] !== ' ' });
  }
  return groups.filter((g) => g.tasks.length > 0).map((g, i) => ({ ...g, index: i + 1 }));
}

export function parseDeltaSpec(md: string, capability: string): Requirement[] {
  const out: Requirement[] = [];
  let kind: DeltaKind | undefined;
  let req: Requirement | undefined;
  let scenario: Scenario | undefined;
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const title = h[2]!;
      const section = /^(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements$/i.exec(title);
      if (level === 2) {
        kind = section ? (section[1]!.toUpperCase() as DeltaKind) : undefined;
        req = undefined;
        scenario = undefined;
        continue;
      }
      const r = level === 3 ? /^Requirement:\s*(.+)$/i.exec(title) : null;
      if (r && kind) {
        req = { capability, kind, name: r[1]!.trim(), text: '', scenarios: [] };
        out.push(req);
        scenario = undefined;
        continue;
      }
      const s = level === 4 ? /^Scenario:\s*(.+)$/i.exec(title) : null;
      if (s && req) {
        scenario = { name: s[1]!.trim(), text: '' };
        req.scenarios.push(scenario);
        continue;
      }
      if (level <= 4) {
        scenario = undefined;
        if (level <= 3) req = undefined;
        continue;
      }
    }
    if (scenario) scenario.text += line + '\n';
    else if (req) req.text += line + '\n';
  }
  for (const r of out) {
    r.text = r.text.trim();
    for (const s of r.scenarios) s.text = s.text.trim();
  }
  return out;
}

function deltaFiles(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return deltaFiles(p, base);
    return e.name === 'spec.md' ? [p] : [];
  });
}

export function parseChange(root: string, name: string): Change {
  const dir = changeDir(root, name);
  if (!fs.existsSync(dir)) throw new Error(`No such OpenSpec change: openspec/changes/${name}`);
  const specsDir = path.join(dir, 'specs');
  const requirements = deltaFiles(specsDir).flatMap((f) =>
    parseDeltaSpec(read(f), path.relative(specsDir, path.dirname(f)).split(path.sep).join('/')),
  );
  const tasksMd = read(path.join(dir, 'tasks.md'));
  return {
    name,
    dir,
    proposal: read(path.join(dir, 'proposal.md')),
    design: read(path.join(dir, 'design.md')),
    tasksMd,
    taskGroups: parseTasks(tasksMd),
    requirements,
    skipSpecs: /^skip_specs:\s*true\s*$/m.test(read(path.join(dir, '.openspec.yaml'))),
  };
}

/** Structural checks the factory relies on (the openspec CLI's own validation is run in addition when installed). */
export function validateStructure(change: Change): string[] {
  const problems: string[] = [];
  if (!change.proposal.trim()) problems.push('proposal.md is missing or empty');
  if (!change.taskGroups.length) problems.push('tasks.md is missing or has no checkbox tasks ("- [ ] 1.1 ...")');
  const behavioural = change.requirements.filter((r) => r.kind === 'ADDED' || r.kind === 'MODIFIED');
  if (!change.requirements.length && !change.skipSpecs) {
    problems.push('The change has no delta specs: add specs/<capability>/spec.md with "## ADDED Requirements" (or set skip_specs: true in .openspec.yaml for work with no behaviour change)');
  }
  const seen = new Set<string>();
  for (const r of behavioural) {
    const where = `${r.capability}: Requirement "${r.name}"`;
    const key = `${r.capability}/${r.name}`.toLowerCase();
    if (seen.has(key)) problems.push(`${where} is defined twice`);
    seen.add(key);
    if (!/\b(SHALL|MUST)\b/.test(r.text)) problems.push(`${where} must state its behaviour with SHALL or MUST`);
    if (!r.scenarios.length) problems.push(`${where} has no "#### Scenario:" (every requirement needs at least one)`);
    for (const s of r.scenarios) {
      if (!/\bWHEN\b/i.test(s.text) || !/\bTHEN\b/i.test(s.text)) {
        problems.push(`${where}, Scenario "${s.name}" needs WHEN and THEN lines`);
      }
    }
  }
  return problems;
}

/** Tick the checkboxes of the given task groups (1-based, as numbered by parseTasks). Returns how many were ticked. */
export function tickTaskGroups(tasksFile: string, groups: number[]): number {
  if (!fs.existsSync(tasksFile) || !groups.length) return 0;
  const wanted = new Set(groups);
  let ticked = 0;
  let groupIndex = 0;
  let newGroup = true; // a "##" heading (or the file start) opens a group once it holds a task
  const out = fs
    .readFileSync(tasksFile, 'utf8')
    .split('\n')
    .map((line) => {
      if (/^##\s+/.test(line)) {
        newGroup = true;
        return line;
      }
      const task = /^(\s*-\s\[)([ xX])(\]\s+.+)$/.exec(line);
      if (!task) return line;
      if (newGroup) {
        groupIndex++;
        newGroup = false;
      }
      if (task[2] === ' ' && wanted.has(groupIndex)) {
        ticked++;
        return `${task[1]}x${task[3]}`;
      }
      return line;
    });
  if (ticked) fs.writeFileSync(tasksFile, out.join('\n'));
  return ticked;
}

export interface CliResult {
  ok: boolean;
  problems: string[];
  output: string;
}

export function createOpenSpecCli(bin: string) {
  let available: boolean | undefined;
  return {
    async isAvailable(): Promise<boolean> {
      available ??= (await run(bin, ['--version'], { cwd: process.cwd(), timeoutMs: 15_000 })).code === 0;
      return available;
    },
    async validate(root: string, name: string): Promise<CliResult> {
      const r = await run(bin, ['validate', name, '--strict', '--json', '--no-interactive'], {
        cwd: root,
        timeoutMs: 60_000,
      });
      const output = (r.stdout + r.stderr).trim();
      if (r.code === 0) return { ok: true, problems: [], output };
      const problems: string[] = [];
      try {
        const json = JSON.parse(r.stdout) as { items?: { issues?: { level?: string; path?: string; message: string }[] }[] };
        for (const item of json.items ?? []) {
          for (const issue of item.issues ?? []) {
            if (issue.level && issue.level.toLowerCase() !== 'error') continue;
            problems.push(`openspec: ${issue.path ? `${issue.path}: ` : ''}${issue.message}`);
          }
        }
      } catch {
        // not JSON: fall through to raw output
      }
      if (!problems.length) problems.push(`openspec validate failed: ${output.slice(-800)}`);
      return { ok: false, problems, output };
    },
    async archive(root: string, name: string): Promise<CliResult> {
      const r = await run(bin, ['archive', name, '--yes'], { cwd: root, timeoutMs: 120_000 });
      const output = (r.stdout + r.stderr).trim();
      return { ok: r.code === 0, problems: r.code === 0 ? [] : [output.slice(-800)], output };
    },
  };
}

export type OpenSpecCli = ReturnType<typeof createOpenSpecCli>;
