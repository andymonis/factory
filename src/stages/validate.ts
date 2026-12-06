import { ask, type Ctx } from '../ctx.ts';
import { diffAgainst } from '../git.ts';
import { formatGateFailure, runGates, type GateResult } from '../gates.ts';
import type { WorkItem } from '../queue.ts';
import { describeItem } from './plan.ts';

export interface ReviewVerdict {
  verdict: 'pass' | 'fail';
  summary: string;
  criteria: { criterion: string; met: boolean; evidence: string }[];
  issues: { severity: 'blocking' | 'minor'; description: string; file?: string }[];
}

export interface Validation {
  passed: boolean;
  /** Markdown fed back to the builder when validation fails */
  report: string;
  gates: GateResult[];
  review?: ReviewVerdict;
  failedGates: string[];
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    summary: { type: 'string' },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          criterion: { type: 'string' },
          met: { type: 'boolean' },
          evidence: { type: 'string' },
        },
        required: ['criterion', 'met', 'evidence'],
      },
    },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'minor'] },
          description: { type: 'string' },
          file: { type: 'string' },
        },
        required: ['severity', 'description'],
      },
    },
  },
  required: ['verdict', 'summary', 'criteria', 'issues'],
};

/** Deterministic gates first (cheap, objective), then an independent fresh-context reviewer. */
export async function validate(ctx: Ctx, item: WorkItem, cwd: string): Promise<Validation> {
  const gates = await runGates(cwd, ctx.config.gates);
  const failed = gates.results.filter((r) => !r.passed);
  if (!gates.passed) {
    return {
      passed: false,
      gates: gates.results,
      failedGates: failed.map((r) => r.name),
      report: failed.map(formatGateFailure).join('\n\n'),
    };
  }

  const diff = await diffAgainst(cwd, ctx.config.baseBranch);
  const result = await ask(ctx, {
    itemId: item.id,
    role: 'review',
    cwd,
    jsonSchema: REVIEW_SCHEMA,
    prompt: `${describeItem(ctx, item)}\n\n## Change under review\n${diff.stat}\n\n\`\`\`diff\n${diff.patch}\n\`\`\`\n\nAll automated gates (${ctx.config.gates.map((g) => g.name).join(', ')}) passed. Review the change.`,
  });
  const review = result.structured as ReviewVerdict | undefined;
  if (!review) throw new Error('Reviewer returned no structured verdict');

  // The verdict field alone is not trusted: unmet criteria or blocking issues always fail the review.
  const unmet = review.criteria.filter((c) => !c.met);
  const blocking = review.issues.filter((i) => i.severity === 'blocking');
  const passed = review.verdict === 'pass' && unmet.length === 0 && blocking.length === 0;
  const report = passed
    ? ''
    : [
        '### Independent review failed',
        review.summary,
        ...unmet.map((c) => `- Acceptance criterion NOT met: ${c.criterion} (${c.evidence})`),
        ...blocking.map((i) => `- Blocking${i.file ? ` [${i.file}]` : ''}: ${i.description}`),
      ].join('\n');
  return { passed, report, gates: gates.results, review, failedGates: passed ? [] : ['review'] };
}
