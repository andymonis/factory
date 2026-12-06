import { run } from '../proc.ts';
import type { Agent, AgentRequest, AgentResult } from './types.ts';

interface ClaudeJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  session_id?: string;
}

export function buildClaudeArgs(req: AgentRequest): string[] {
  const args = ['-p', '--output-format', 'json'];
  if (req.systemPrompt) args.push('--append-system-prompt', req.systemPrompt);
  if (req.allowedTools?.length) args.push('--allowedTools', req.allowedTools.join(','));
  if (req.disallowedTools?.length) args.push('--disallowedTools', req.disallowedTools.join(','));
  if (req.permissionMode) args.push('--permission-mode', req.permissionMode);
  if (req.model) args.push('--model', req.model);
  if (req.maxBudgetUsd) args.push('--max-budget-usd', String(req.maxBudgetUsd));
  if (req.jsonSchema) args.push('--json-schema', JSON.stringify(req.jsonSchema));
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  return args;
}

export function parseClaudeOutput(stdout: string): ClaudeJson | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.find((m: ClaudeJson) => m?.type === 'result') as ClaudeJson | undefined;
  } catch {
    return undefined;
  }
}

export function createClaudeAgent(opts: { bin?: string; timeoutMs: number }): Agent {
  return {
    async run(req: AgentRequest): Promise<AgentResult> {
      // The prompt goes over stdin so long prompts never hit argv limits
      const proc = await run(opts.bin ?? 'claude', buildClaudeArgs(req), {
        cwd: req.cwd,
        input: req.prompt,
        timeoutMs: opts.timeoutMs,
      });
      if (proc.timedOut) {
        return { text: `Agent timed out after ${opts.timeoutMs / 1000}s`, costUsd: 0, isError: true };
      }
      const json = parseClaudeOutput(proc.stdout);
      if (!json) {
        const detail = (proc.stderr || proc.stdout).trim().slice(-800);
        return { text: `claude exited with code ${proc.code}: ${detail}`, costUsd: 0, isError: true };
      }
      const result: AgentResult = {
        text: json.result ?? '',
        costUsd: json.total_cost_usd ?? 0,
        isError: Boolean(json.is_error) || (json.subtype !== undefined && json.subtype !== 'success'),
      };
      if (json.structured_output !== undefined) result.structured = json.structured_output;
      if (json.session_id) result.sessionId = json.session_id;
      if (result.isError && !result.text) result.text = `claude reported ${json.subtype ?? 'an error'}`;
      return result;
    },
  };
}
