import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  input?: string;
  timeoutMs?: number;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
}

const active = new Set<ChildProcess>();

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function killAll(): void {
  for (const child of active) killTree(child, 'SIGTERM');
}

export function run(command: string, args: string[], opts: RunOptions): Promise<ProcResult> {
  return new Promise((resolve) => {
    // detached => own process group, so a timeout can kill grandchildren (e.g. npm -> node)
    const child = spawn(command, args, {
      cwd: opts.cwd,
      shell: opts.shell ?? false,
      ...(opts.env && { env: { ...process.env, ...opts.env } }),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    active.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child, 'SIGKILL');
        }, opts.timeoutMs)
      : undefined;
    const finish = (code: number, extra = ''): void => {
      if (timer) clearTimeout(timer);
      active.delete(child);
      resolve({ code, stdout, stderr: stderr + extra, timedOut });
    };
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('error', (err) => finish(-1, String(err)));
    child.on('close', (code) => finish(code ?? -1));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

export interface Service {
  child: ChildProcess;
  exited: () => boolean;
}

/** Start a long-lived shell command with output appended to logFile. Tracked so a Ctrl-C kills it too. */
export function spawnService(command: string, cwd: string, logFile: string, env: NodeJS.ProcessEnv = {}): Service {
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(command, [], {
    cwd,
    shell: true,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...env },
  });
  fs.closeSync(fd);
  active.add(child);
  let done = false;
  child.on('close', () => {
    done = true;
    active.delete(child);
  });
  child.on('error', () => {
    done = true;
    active.delete(child);
  });
  return { child, exited: () => done };
}

export async function stopService(svc: Service): Promise<void> {
  if (svc.exited()) return;
  killTree(svc.child, 'SIGTERM');
  for (let i = 0; i < 30 && !svc.exited(); i++) await new Promise((r) => setTimeout(r, 100));
  if (!svc.exited()) killTree(svc.child, 'SIGKILL');
}
