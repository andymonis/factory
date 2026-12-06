# factory

A lightweight, local software factory. Give it a requirement; it decomposes it into a queue of work items and
runs each through **plan → build → validate** in an isolated git worktree. Validation failures are sent back to the
builder automatically. Green work is merged automatically or held for your review.

Agents are driven through Claude Code headless (`claude -p`) using your existing login. The backend sits behind the
`Agent` interface in `src/agents/types.ts`, so another backend (e.g. Copilot CLI) can be added.

## Use

Requires Node >= 22.18 and the `claude` CLI. Run from the root of the app repo you want to build in (it needs at
least one commit, on the branch named by `baseBranch`).

```sh
npm run build && npm link           # once, in this repo; or run: node /path/to/factory/src/cli.ts <cmd>

factory init                        # creates .factory/{config.json,rules/}
factory run "Build a REST service for ..."   # drafts an OpenSpec change for you to review
factory spec approve <name>         # commit the spec, queue its work items
factory work                        # build the queue
factory status
factory approve F-003               # merge a ready-for-review item
factory reject F-003 "use zod for validation"   # back to the builder with your feedback
factory observe [--watch]           # outer loop: run + watch the live app, file production problems
factory retro                       # analyse failures, propose rules
factory rules [approve|reject <R-id>]   # review, adopt or revert learned rules
factory metrics                     # first-pass rate, iterations, cost, escapes
factory logs F-003
factory stop                        # kill switch
```

## Spec-driven requirements (OpenSpec)

Requirements are written as [OpenSpec](https://github.com/Fission-AI/OpenSpec) changes: plain Markdown under
`openspec/changes/<name>/` (`proposal.md`, delta specs in `specs/<capability>/spec.md`, `design.md`, `tasks.md`).
Existing behaviour lives in `openspec/specs/`.

1. `factory run "<requirement>"` (or `factory spec "<idea>"`) has a **spec author agent** read the code and the current
   specs and draft a change. It can only write inside `openspec/changes/`. Ambiguities become recorded assumptions
   and open questions rather than blocking the run.
2. The draft is **validated** (every requirement has SHALL/MUST and a GIVEN/WHEN/THEN scenario, tasks exist, plus
   `openspec validate --strict` when the CLI is installed). Problems are sent back to the author, like the build loop.
3. **You review** the Markdown (edit it freely, or `factory spec revise <name> "<feedback>"`), then
   `factory spec approve <name>`. Set `spec.autoApprove: true` to skip this gate.
4. Approval commits the change to the base branch and splits it into work items. Each item implements whole task
   groups from `tasks.md`; its **acceptance criteria are the spec's scenarios**, so the reviewer agent checks the
   code against the spec itself. Items tick their tasks in `tasks.md` as they merge.
5. When every item of a change has merged, the factory runs `openspec archive <name> --yes`, which merges the deltas
   into `openspec/specs/` and moves the change to `openspec/changes/archive/`. The specs stay a true description of
   the system, and the next change is drafted against them.

The `openspec` CLI is optional but recommended (`npm install -g @fission-ai/openspec`, Node >= 22.20, or Homebrew):
without it only the built-in validation runs and archiving is skipped (the factory tells you the command to run).
`factory init` creates `openspec/specs/` and `openspec/changes/`; run `openspec init` as well if you also want
OpenSpec's slash commands in your own editor. Use `factory intake "<requirement>"` to bypass specs entirely.

```json
"spec": { "enabled": true, "autoApprove": false, "archiveOnComplete": true, "maxRevisions": 3, "bin": "openspec" }
```

## How it works

| Stage | What happens |
| --- | --- |
| Spec | Author agent drafts an OpenSpec change; validated, then approved by you (see above) |
| Intake | Read-only agent splits the approved change (or a raw requirement) into small items with acceptance criteria and dependencies |
| Plan | Read-only agent writes `plan.md` for the item |
| Build | Agent implements in `.factory/worktrees/<id>` on branch `factory/<id>`; the factory commits |
| Validate | Gates in `config.json` (build/lint/test) run first, then an independent reviewer agent checks the diff against the acceptance criteria. Any failure is fed back to the builder (up to `maxIterations`) |
| Review | `autonomy: "manual"` waits for `factory approve`; `"auto-on-green"` merges when green and the diff is <= `autoMergeMaxChangedLines` |

Items whose dependencies are not yet merged wait, so in `manual` mode a dependent item waits for your approval of
the earlier one.

State lives in `.factory/` (queue, runs, ledger are git-ignored; `config.json` and `rules/` are tracked). Every
agent call is recorded in `runs/<id>/events.jsonl` and `ledger.jsonl`, and enforced against `budgets.perItemUsd` and
`budgets.perDayUsd`.

Rules in `.factory/rules/*.md` are appended to every agent's system prompt - this is where learned skills and rules go.

## Outer loop (run and observe)

Add an `app` section to `.factory/config.json`:

```json
"app": {
  "startCommand": "PORT=4010 npm start",
  "healthUrl": "http://127.0.0.1:4010/health",
  "buildCommand": "npm run build",
  "smokeCommand": "node smoke.js",
  "checkIntervalSec": 15
}
```

The app runs from `.factory/worktrees/_live`, a detached checkout of the base branch, so your own checkout is never
touched. Each check covers: the process is up and `healthUrl` is healthy; `smokeCommand` exits 0 (it gets `APP_URL`);
and new app output has no lines matching `errorPatterns` (defaults catch `Error:`, `Unhandled`, `uncaught`, `FATAL`).

Any problem becomes a priority-1 `production` work item with the evidence attached. Problems are deduplicated by
fingerprint, so an open item suppresses repeats. The normal inner loop then fixes it.

- After every merge the factory does a one-shot live check automatically.
- `factory observe --watch` keeps the app running, restarts it when the base branch moves or it crashes, and keeps
  checking. Run `factory work --watch` in a second terminal to fix what it files.

## Learning loop

Every failure the factory sees is evidence: validation reports sent back to the builder, your `factory reject`
feedback, and production incidents (including which earlier item caused them).

- A **retrospective agent** reads that evidence for items finished since the last retro, and proposes at most
  `learning.maxProposalsPerRetro` short rules. It only proposes patterns that recur or clearly generalise, and
  proposes nothing if there is no pattern. Items that went smoothly are never sent to it.
- The worker runs it automatically every `learning.retroEveryItems` finished items (default 3; 0 disables).
  `factory retro` runs it on demand.
- Proposals wait in `factory rules`. `factory rules approve R-001` writes `.factory/rules/10-learned-R-001.md`, which
  is added to every agent's prompt from then on. Set `learning.autoApprove: true` to adopt them immediately.
- `factory rules reject R-001` rejects a proposal, or **reverts** an adopted rule by deleting its file. Rules are
  tracked in git (commit them), with the evidence recorded in a comment.
- `factory metrics` shows first-pass rate (passed validation first time, no human rework), average iterations, cost
  per item and escape rate (items that later caused a production incident). `factory rules` compares these before
  and after each adopted rule, so you can see whether a rule helped and revert it if not.

```json
"learning": { "retroEveryItems": 3, "autoApprove": false, "maxProposalsPerRetro": 3 }
```

## Not built yet

- Automatic revert of a merge that breaks the live app
- Copilot CLI adapter, parallel workers, dashboard
