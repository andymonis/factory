import path from 'node:path';

export interface Paths {
  root: string;
  dir: string;
  config: string;
  queue: string;
  runs: string;
  rules: string;
  worktrees: string;
  ledger: string;
  appLog: string;
  proposals: string;
  specs: string;
  retroState: string;
  stop: string;
}

export function makePaths(root: string): Paths {
  const dir = path.join(root, '.factory');
  return {
    root,
    dir,
    config: path.join(dir, 'config.json'),
    queue: path.join(dir, 'queue'),
    runs: path.join(dir, 'runs'),
    rules: path.join(dir, 'rules'),
    worktrees: path.join(dir, 'worktrees'),
    ledger: path.join(dir, 'ledger.jsonl'),
    appLog: path.join(dir, 'app.log'),
    proposals: path.join(dir, 'proposals'),
    specs: path.join(dir, 'specs'),
    retroState: path.join(dir, 'retro-state.json'),
    stop: path.join(dir, 'STOP'),
  };
}
