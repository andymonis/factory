import type { Role } from '../config.ts';

export interface AgentRequest {
  role: Role;
  prompt: string;
  cwd: string;
  systemPrompt?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: string;
  model?: string;
  maxBudgetUsd?: number;
  jsonSchema?: object;
  resumeSessionId?: string;
}

export interface AgentResult {
  text: string;
  structured?: unknown;
  costUsd: number;
  sessionId?: string;
  isError: boolean;
}

/** A coding-agent backend. Claude Code today; others (e.g. Copilot CLI) can implement the same interface. */
export interface Agent {
  run(req: AgentRequest): Promise<AgentResult>;
}
