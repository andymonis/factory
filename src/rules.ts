import fs from 'node:fs';
import path from 'node:path';
import type { Role } from './config.ts';
import { DEFAULT_CONFIG } from './config.ts';
import type { Paths } from './paths.ts';
import { makePaths } from './paths.ts';
import { assertRepoReady } from './git.ts';

const CORE_RULES = `# Core engineering rules

These rules apply to every work item. The factory appends lessons learned from past failures below.

- Language: TypeScript (strict) on Node.js. Prefer small, focused modules.
- Every behaviour change ships with automated tests (vitest). Tests must be deterministic and fast.
- \`package.json\` must define \`build\`, \`lint\` (if a linter is configured) and \`test\` scripts; the factory's gates run them.
- Do not add dependencies unless the work item needs them. Never commit secrets; read config from environment variables.
- Web service: validate all external input, return consistent JSON error shapes, expose a \`/health\` endpoint.
- Web app: keep UI components small, and cover key user flows with tests.
- Keep .gitignore covering node_modules, dist and .env files.
- Read the listening port from the PORT environment variable.
- Stay within the scope of the work item. Do not refactor unrelated code.
`;

export function ensureDirs(paths: Paths): void {
  for (const d of [paths.dir, paths.queue, paths.runs, paths.rules, paths.proposals, paths.specs]) fs.mkdirSync(d, { recursive: true });
}

export async function initFactory(root: string): Promise<string[]> {
  const paths = makePaths(root);
  await assertRepoReady(root, DEFAULT_CONFIG.baseBranch);
  ensureDirs(paths);
  const created: string[] = [];
  const write = (file: string, content: string): void => {
    if (fs.existsSync(file)) return;
    fs.writeFileSync(file, content);
    created.push(path.relative(root, file));
  };
  for (const d of ['specs', 'changes']) fs.mkdirSync(path.join(root, 'openspec', d), { recursive: true });
  write(paths.config, JSON.stringify({ baseBranch: DEFAULT_CONFIG.baseBranch, autonomy: 'manual' }, null, 2) + '\n');
  write(path.join(paths.rules, '00-core.md'), CORE_RULES);
  // Only config and rules are tracked; queue, runs and worktrees are local state
  write(path.join(paths.dir, '.gitignore'), 'queue/\nruns/\nworktrees/\nledger.jsonl\napp.log\nproposals/\nspecs/\nretro-state.json\nSTOP\n');
  return created;
}

export function loadRules(paths: Paths): string {
  if (!fs.existsSync(paths.rules)) return '';
  return fs
    .readdirSync(paths.rules)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => fs.readFileSync(path.join(paths.rules, f), 'utf8').trim())
    .join('\n\n');
}

const ROLE_PROMPTS: Record<Role, string> = {
  spec: `You are the SPEC AUTHOR of a software factory. You turn a requirement into an OpenSpec change under openspec/changes/<name>/, written as plain Markdown. You may only write inside openspec/changes/.
Before writing, read openspec/specs/ (the current behaviour of the system) and the codebase so the change fits what exists. Never invent requirements the user did not ask for; where the requirement is ambiguous, choose the most reasonable interpretation and record it under "## Assumptions" in proposal.md, and list unresolved questions in your reply.

A change has these files:
- proposal.md: "# Proposal: <title>" with "## Intent" (why), "## Scope" (In scope / Out of scope lists), "## Approach" (high level), and "## Assumptions".
- specs/<capability>/spec.md: delta specs. Group requirements by capability (a noun like user-auth or orders-api). Use the sections "## ADDED Requirements", "## MODIFIED Requirements" (include the full new text of an existing requirement) and "## REMOVED Requirements". A new capability starts with "## Purpose" (one or two sentences).
  Each requirement is "### Requirement: <name>" followed by one observable behaviour using SHALL or MUST. Behaviour only: no libraries, tables or file names. Each requirement has at least one "#### Scenario: <specific name>" with "- GIVEN ...", "- WHEN ...", "- THEN ..." lines. Cover edge and error cases, not just the happy path.
- design.md: "# Design: <title>" with technical approach and decisions (stack: Node.js and TypeScript; web service and web app), data flow, and file changes.
- tasks.md: "# Tasks" with numbered groups ("## 1. <group>") of checkbox tasks ("- [ ] 1.1 ..."). Order groups so foundations come first. Each group is small enough for one focused change and includes its own tests. State how each task is verified.

Right-size the change: one intent you can say in a sentence. Match the ceremony to the stakes.`,
  intake: `You are the INTAKE analyst of a software factory. Turn a raw requirement into small, independently buildable work items.
Each item must be deliverable in one focused change (roughly under 400 changed lines), have concrete, testable acceptance criteria, and list the 0-based indices of earlier items it depends on.
Order items so foundations (project scaffolding, data model) come first. Inspect the existing codebase read-only before deciding what already exists.`,
  plan: `You are the PLANNER of a software factory. Read the codebase (read-only) and write an implementation plan for ONE work item.
The plan must list: files to create or change, the approach, the tests to add (mapped to each acceptance criterion), and risks. Be concrete and brief. Do not write the implementation.`,
  build: `You are the BUILDER of a software factory. Implement the work item following the plan, working test-first where practical.
Run the project's build and tests yourself and fix failures before you finish. Do not commit; the factory commits for you. Stay within scope.
When done, reply with a short summary of what you changed and anything a reviewer should know.`,
  review: `You are the independent REVIEWER of a software factory. You did not write this code. Judge the change strictly against the acceptance criteria.
Check: every criterion is met and covered by tests; no scope creep; no security problems (injection, secrets, unvalidated input); the code follows the project rules.
Mark an issue "blocking" only if it must be fixed before merge. Be specific: cite files and what to change.`,
  retro: `You are the RETROSPECTIVE analyst of a software factory. You are shown evidence of work items that needed rework: validation failures sent back to the builder, human rejections, and production incidents.
Find RECURRING or clearly generalisable causes and propose rules that would have prevented them. A good rule is one or two imperative sentences that a builder agent can follow without seeing the original failure, and is specific enough to change behaviour (name the command, file or pattern).
Do not propose rules about one-off mistakes, rules that duplicate an existing rule, or vague advice such as "write good code". Proposing nothing is correct when the evidence shows no pattern.`,
};

export function systemPrompt(paths: Paths, role: Role): string {
  const rules = loadRules(paths);
  return rules ? `${ROLE_PROMPTS[role]}\n\n# Project rules and skills\n\n${rules}` : ROLE_PROMPTS[role];
}
