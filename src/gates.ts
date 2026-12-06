import type { GateConfig } from './config.ts';
import { run } from './proc.ts';

export interface GateResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  output: string;
}

export interface GatesOutcome {
  passed: boolean;
  results: GateResult[];
}

const MAX_OUTPUT = 6000;

/** Run gates in order, stopping at the first failure (later gates are noise once an earlier one fails). */
export async function runGates(cwd: string, gates: GateConfig[]): Promise<GatesOutcome> {
  const results: GateResult[] = [];
  for (const gate of gates) {
    const start = Date.now();
    const r = await run(gate.command, [], { cwd, shell: true, timeoutMs: (gate.timeoutSec ?? 300) * 1000 });
    const combined = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim();
    const result: GateResult = {
      name: gate.name,
      command: gate.command,
      passed: r.code === 0 && !r.timedOut,
      exitCode: r.code,
      timedOut: r.timedOut,
      durationMs: Date.now() - start,
      output: combined.length > MAX_OUTPUT ? '...' + combined.slice(-MAX_OUTPUT) : combined,
    };
    results.push(result);
    if (!result.passed) break;
  }
  return { passed: results.every((r) => r.passed), results };
}

export function formatGateFailure(r: GateResult): string {
  const why = r.timedOut ? 'timed out' : `exited with code ${r.exitCode}`;
  return `### Gate "${r.name}" failed (${why})\nCommand: \`${r.command}\`\n\n\`\`\`\n${r.output}\n\`\`\``;
}
