import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from './agents/types.ts';
import { DEFAULT_CONFIG, type AppConfig } from './config.ts';
import type { Ctx } from './ctx.ts';
import { checkApp, fileProblems, startApp, verifyLive } from './live.ts';
import { makePaths } from './paths.ts';
import { stopService } from './proc.ts';
import { listItems, nextQueued } from './queue.ts';
import { ensureDirs } from './rules.ts';

let root: string;
let port: number;

const SERVER = `
const http = require('node:http');
const mode = process.env.MODE || 'ok';
http.createServer((req, res) => {
  if (req.url === '/health') { res.statusCode = mode === 'unhealthy' ? 500 : 200; return res.end('ok'); }
  res.end('hi');
}).listen(Number(process.env.PORT), () => {
  if (mode === 'logerror') console.error('TypeError: cannot read properties of undefined (reading 42)\\n    at handler (server.js:9:1)');
});
`;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

function ctxWith(app: Partial<AppConfig>): Ctx {
  const agent: Agent = { run: () => Promise.reject(new Error('no agent expected')) };
  return {
    paths: makePaths(root),
    agent,
    log: () => {},
    config: {
      ...DEFAULT_CONFIG,
      setupCommand: null,
      app: {
        startCommand: 'node server.js',
        healthUrl: `http://127.0.0.1:${port}/health`,
        startupTimeoutSec: 10,
        env: { PORT: String(port) },
        ...app,
      },
    },
  };
}

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-live-')));
  fs.writeFileSync(path.join(root, 'server.js'), SERVER);
  ensureDirs(makePaths(root));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, '.gitignore'), '.factory/\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  port = await freePort();
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('outer loop', () => {
  it('reports nothing for a healthy app and leaves it stopped afterwards', async () => {
    const ctx = ctxWith({ smokeCommand: 'node -e "process.exit(0)"' });
    expect(await verifyLive(ctx)).toEqual([]);
    expect(listItems(ctx.paths)).toEqual([]);
    expect(await fetch(ctx.config.app!.healthUrl).catch(() => null)).toBeNull();
  });

  it('files a production item for an error in the app output, once', async () => {
    const ctx = ctxWith({ env: { PORT: String(port), MODE: 'logerror' } });
    const [item] = await verifyLive(ctx, 'F-007');
    expect(item).toMatchObject({ source: 'production', priority: 1, parentId: 'F-007', status: 'queued' });
    expect(item!.description).toContain('TypeError: cannot read properties');
    expect(item!.description).toContain('server.js:9:1');

    expect(await verifyLive(ctx)).toEqual([]); // same problem, item still open
    expect(listItems(ctx.paths)).toHaveLength(1);
    expect(nextQueued(ctx.paths)?.id).toBe(item!.id);
  });

  it('files an item when the health check fails or the smoke test fails', async () => {
    const unhealthy = ctxWith({ env: { PORT: String(port), MODE: 'unhealthy' }, startupTimeoutSec: 2 });
    const [startup] = await verifyLive(unhealthy);
    expect(startup!.title).toContain('fails to start');

    const smoke = ctxWith({ smokeCommand: 'node -e "console.error(process.env.APP_URL); process.exit(3)"' });
    const started = await startApp(smoke);
    try {
      const problems = await checkApp(smoke, started.app!);
      expect(problems.map((p) => p.kind)).toEqual(['smoke']);
      expect(problems[0]!.detail).toContain(`http://127.0.0.1:${port}`);
      expect(fileProblems(smoke, problems)).toHaveLength(1);
    } finally {
      await stopService(started.app!.service);
    }
  });

  it('detects a crashed app', async () => {
    const ctx = ctxWith({});
    const started = await startApp(ctx);
    await stopService(started.app!.service);
    const problems = await checkApp(ctx, started.app!);
    expect(problems.map((p) => p.kind)).toContain('health');
  });
});
