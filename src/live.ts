import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { AppConfig } from './config.ts';
import type { Ctx } from './ctx.ts';
import { checkStop, StopError } from './ctx.ts';
import { git, prepareLiveCheckout, runSetup } from './git.ts';
import { run, spawnService, stopService, type Service } from './proc.ts';
import { createItem, listItems, type WorkItem } from './queue.ts';
import { emit } from './runlog.ts';

export interface Problem {
  kind: 'startup' | 'health' | 'smoke' | 'log';
  title: string;
  detail: string;
  fingerprint: string;
}

export interface RunningApp {
  /** Checkout the app runs from */
  dir: string;
  service: Service;
  logOffset: number;
}

const DEFAULT_ERROR_PATTERNS = ['\\bUnhandled', '\\buncaught', '\\bFATAL\\b', '^\\s*(\\w+)?Error:'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fingerprint(kind: string, text: string): string {
  const normalised = text.replace(/0x[0-9a-f]+|\d+/gi, 'N').replace(/\s+/g, ' ').trim().slice(0, 200);
  return createHash('sha1').update(`${kind}:${normalised}`).digest('hex').slice(0, 12);
}

function tail(text: string, chars = 2500): string {
  return text.length > chars ? '...' + text.slice(-chars) : text;
}

export async function isHealthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
    return res.status < 400;
  } catch {
    return false;
  }
}

function appOf(ctx: Ctx): AppConfig {
  if (!ctx.config.app) throw new Error('No "app" section in .factory/config.json (needs startCommand and healthUrl)');
  return ctx.config.app;
}

/** Install, build and start the app from a live checkout of the base branch, then wait until it is healthy. */
export async function startApp(ctx: Ctx): Promise<{ app?: RunningApp; problem?: Problem }> {
  const cfg = appOf(ctx);
  const startupProblem = (detail: string): Problem => ({
    kind: 'startup',
    title: 'The app fails to start',
    detail: tail(detail),
    fingerprint: fingerprint('startup', 'start'),
  });

  let root: string;
  try {
    root = await prepareLiveCheckout(ctx.paths, ctx.config.baseBranch);
    await runSetup(ctx.config, root);
  } catch (err) {
    return { problem: startupProblem(String(err instanceof Error ? err.message : err)) };
  }
  if (cfg.buildCommand) {
    const built = await run(cfg.buildCommand, [], { cwd: root, shell: true, timeoutMs: 600_000 });
    if (built.code !== 0) return { problem: startupProblem(`Build failed:\n${built.stdout}\n${built.stderr}`) };
  }

  fs.mkdirSync(ctx.paths.dir, { recursive: true });
  const logOffset = fs.existsSync(ctx.paths.appLog) ? fs.statSync(ctx.paths.appLog).size : 0;
  const service = spawnService(cfg.startCommand, root, ctx.paths.appLog, cfg.env);
  const deadline = Date.now() + (cfg.startupTimeoutSec ?? 60) * 1000;
  while (Date.now() < deadline) {
    if (service.exited()) break;
    if (await isHealthy(cfg.healthUrl)) return { app: { dir: root, service, logOffset } };
    await sleep(300);
  }
  const output = fs.readFileSync(ctx.paths.appLog, 'utf8').slice(logOffset);
  await stopService(service);
  const why = service.exited() && Date.now() < deadline ? 'exited during startup' : 'did not become healthy in time';
  return { problem: startupProblem(`App ${why}. Output:\n${output}`) };
}

/** Health check, smoke command, and a scan of new log output for errors. */
export async function checkApp(ctx: Ctx, app: RunningApp): Promise<Problem[]> {
  const cfg = appOf(ctx);
  const problems: Problem[] = [];

  if (app.service.exited() || !(await isHealthy(cfg.healthUrl))) {
    problems.push({
      kind: 'health',
      title: `Health check fails (${cfg.healthUrl})`,
      detail: `${cfg.healthUrl} is not returning a healthy response${app.service.exited() ? '; the process has exited' : ''}.`,
      fingerprint: fingerprint('health', cfg.healthUrl),
    });
  } else if (cfg.smokeCommand) {
    const url = new URL(cfg.healthUrl);
    const smoke = await run(cfg.smokeCommand, [], {
      cwd: app.dir,
      shell: true,
      timeoutMs: 300_000,
      env: { APP_URL: url.origin },
    });
    if (smoke.code !== 0) {
      problems.push({
        kind: 'smoke',
        title: `Smoke test fails: ${cfg.smokeCommand}`,
        detail: tail(`${smoke.stdout}\n${smoke.stderr}`.trim()),
        fingerprint: fingerprint('smoke', cfg.smokeCommand),
      });
    }
  }

  const buffer = fs.readFileSync(ctx.paths.appLog);
  const fresh = buffer.subarray(app.logOffset).toString('utf8');
  app.logOffset = buffer.length;
  const patterns = (cfg.errorPatterns ?? DEFAULT_ERROR_PATTERNS).map((p) => new RegExp(p, 'i'));
  const lines = fresh.split('\n');
  const seen = new Set<string>();
  lines.forEach((line, i) => {
    if (!patterns.some((p) => p.test(line))) return;
    const fp = fingerprint('log', line);
    if (seen.has(fp)) return;
    seen.add(fp);
    problems.push({
      kind: 'log',
      title: `Error in app output: ${line.trim().slice(0, 80)}`,
      detail: tail(lines.slice(i, i + 15).join('\n')),
      fingerprint: fp,
    });
  });
  return problems;
}

/** Turn problems into production work items, skipping any that already have an open item. */
export function fileProblems(ctx: Ctx, problems: Problem[], parentId?: string): WorkItem[] {
  const closed = new Set(['merged', 'rejected']);
  const open = new Set(
    listItems(ctx.paths)
      .filter((i) => i.fingerprint && !closed.has(i.status))
      .map((i) => i.fingerprint),
  );
  const filed: WorkItem[] = [];
  for (const p of problems) {
    if (open.has(p.fingerprint)) continue;
    open.add(p.fingerprint);
    const item = createItem(ctx.paths, {
      title: `Fix production issue: ${p.title}`,
      description: `The factory observed a problem in the running app (${p.kind}).\n\n## Evidence\n\`\`\`\n${p.detail}\n\`\`\`\n\nFind the root cause and fix it. Add a regression test that fails without the fix.`,
      acceptanceCriteria: [
        `The problem no longer occurs: ${p.title}`,
        'A regression test covers the root cause',
        'All existing tests still pass',
      ],
      source: 'production',
      priority: 1,
      fingerprint: p.fingerprint,
      ...(parentId && { parentId }),
    });
    emit(ctx.paths, item.id, 'incident', { kind: p.kind, fingerprint: p.fingerprint });
    ctx.log(`[${item.id}] filed from production: ${p.title}`);
    filed.push(item);
  }
  return filed;
}

/** One-shot: start the app, check it once, stop it. Used right after a merge. */
export async function verifyLive(ctx: Ctx, parentId?: string): Promise<WorkItem[]> {
  const cfg = appOf(ctx);
  if (await isHealthy(cfg.healthUrl)) {
    ctx.log('App already running at the health URL; skipping one-shot verification (observer will check it)');
    return [];
  }
  const started = await startApp(ctx);
  if (!started.app) return fileProblems(ctx, [started.problem!], parentId);
  try {
    // Give start-up errors a moment to reach the log
    await sleep(500);
    const problems = await checkApp(ctx, started.app);
    ctx.log(problems.length ? `Live check found ${problems.length} problem(s)` : 'Live check OK');
    return fileProblems(ctx, problems, parentId);
  } finally {
    await stopService(started.app.service);
  }
}

/** Keep the app running from the base branch and watch it; restart whenever the base branch moves. */
export async function observe(ctx: Ctx): Promise<void> {
  const cfg = appOf(ctx);
  fs.rmSync(ctx.paths.stop, { force: true });
  let running: RunningApp | undefined;
  let lastHead = '';
  try {
    for (;;) {
      checkStop(ctx);
      const head = await git(ctx.paths.root, ['rev-parse', ctx.config.baseBranch]);
      if (head !== lastHead) {
        if (running) await stopService(running.service);
        running = undefined;
        lastHead = head;
        ctx.log(`Starting app at ${head.slice(0, 7)}`);
        const started = await startApp(ctx);
        if (started.app) running = started.app;
        else fileProblems(ctx, [started.problem!]); // not retried until the base branch changes
      } else if (running) {
        const problems = await checkApp(ctx, running);
        if (problems.length) fileProblems(ctx, problems);
        if (running.service.exited()) {
          running = undefined;
          lastHead = ''; // crashed: restart on the next pass
        }
      }
      await sleep((cfg.checkIntervalSec ?? 15) * 1000);
    }
  } catch (err) {
    if (!(err instanceof StopError)) throw err;
    ctx.log('Observer stopped.');
  } finally {
    if (running) await stopService(running.service);
  }
}
