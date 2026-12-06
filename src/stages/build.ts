import { ask, type Ctx } from '../ctx.ts';
import type { WorkItem } from '../queue.ts';
import { describeItem } from './plan.ts';

export interface BuildResult {
  summary: string;
  sessionId?: string;
}

/**
 * First attempt gets the full brief. When resuming the builder's own session after a failed validation,
 * only the feedback is sent (the session already holds the context).
 */
export async function build(
  ctx: Ctx,
  item: WorkItem,
  cwd: string,
  plan: string,
  feedback: string | null,
  resumeSessionId?: string,
): Promise<BuildResult> {
  let prompt: string;
  if (feedback && resumeSessionId) {
    prompt = `Validation of your previous attempt FAILED. Fix every problem below, re-run the build and tests, and reply with a short summary.\n\n${feedback}`;
  } else {
    prompt = `${describeItem(ctx, item)}\n\n## Plan\n${plan}\n\nImplement this work item now.`;
    if (feedback) prompt += `\n\n## Feedback to address (from previous attempts or the human reviewer)\n${feedback}`;
  }
  const result = await ask(ctx, {
    itemId: item.id,
    role: 'build',
    cwd,
    prompt,
    ...(resumeSessionId && feedback && { resumeSessionId }),
  });
  return { summary: result.text, ...(result.sessionId && { sessionId: result.sessionId }) };
}
