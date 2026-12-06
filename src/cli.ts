#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createClaudeAgent } from './agents/claude.ts';
import { loadConfig } from './config.ts';
import type { Ctx } from './ctx.ts';
import { assertRepoReady } from './git.ts';
import { mergeItem, requeueWithFeedback } from './loop.ts';
import { makePaths } from './paths.ts';
import { killAll } from './proc.ts';
import { listItems, loadItem } from './queue.ts';
import { observe, verifyLive } from './live.ts';
import { formatSummary, itemStats, splitAt, summarise } from './metrics.ts';
import { approveProposal, listProposals, rejectProposal, retro } from './retro.ts';
import { initFactory } from './rules.ts';
import { spendToday } from './runlog.ts';
import { intake } from './stages/intake.ts';
import { approveSpec, draftSpec, listSpecs, loadSpec, reviseSpec, type SpecState } from './stages/spec.ts';
import { work } from './worker.ts';

const HELP = `factory - a lightweight local software factory

Run from the root of the git repository you want to build in.

  factory init                       Create .factory/ (config, rules)
  factory run "<requirement>"        Draft an OpenSpec change for the requirement (spec-driven). With
                                     spec.autoApprove it continues: queue, then work the queue.
  factory spec "<idea>" [--name n]   Draft an OpenSpec change under openspec/changes/<name>/
  factory spec revise <name> "<fb>"  Send a draft back to the spec author with your feedback
  factory spec approve <name>        Commit the change, split it into queued work items
  factory spec list | show <name>    Drafts and their state
  factory intake "<requirement>"     Skip specs: decompose a requirement straight into work items
  factory work [--watch]             Process queued items (inner loop: plan -> build -> validate)
  factory observe [--watch]          Run the app from the base branch and watch it; file production problems
                                     as new queue items (one-shot without --watch). Needs "app" in config.
  factory status                     Show queue, statuses and spend
  factory approve <id>               Merge a ready-for-review item into the base branch
  factory reject <id> "<feedback>"   Send an item back to the builder with your feedback
  factory retro                      Run the retrospective now: analyse failures, propose rules
  factory rules                      List proposed and adopted rules (with before/after quality)
  factory rules approve <R-id>       Adopt a proposed rule (written to .factory/rules/)
  factory rules reject <R-id>        Reject a proposal, or revert an adopted rule
  factory metrics                    First-pass rate, iterations, cost and escapes per item
  factory logs <id>                  Show the run log for an item
  factory stop                       Kill switch: running workers stop at the next step
`;

function makeCtx(root: string): Ctx {
  const paths = makePaths(root);
  const config = loadConfig(paths);
  const agent = createClaudeAgent({ timeoutMs: config.agentTimeoutSec * 1000 });
  return { paths, config, agent, log: (m) => console.log(`${new Date().toTimeString().slice(0, 8)} ${m}`) };
}

async function readyCtx(root: string): Promise<Ctx> {
  const ctx = makeCtx(root);
  if (!fs.existsSync(ctx.paths.dir)) throw new Error('Not initialised. Run: factory init');
  await assertRepoReady(root, ctx.config.baseBranch);
  return ctx;
}

function printSpec(s: SpecState): void {
  console.log(`\nSpec ${s.name} (${s.status}): ${s.summary}`);
  console.log(`  Files: openspec/changes/${s.name}/  (edit them freely, then approve)`);
  if (s.assumptions.length) console.log(`  Assumptions:\n${s.assumptions.map((a) => `    - ${a}`).join('\n')}`);
  if (s.openQuestions.length) console.log(`  Open questions:\n${s.openQuestions.map((q) => `    - ${q}`).join('\n')}`);
  if (s.problems.length) console.log(`  Validation problems:\n${s.problems.map((p) => `    - ${p}`).join('\n')}`);
  if (s.status === 'draft') {
    console.log(`  Next: factory spec approve ${s.name}   or   factory spec revise ${s.name} "<feedback>"`);
  }
}

function printStatus(ctx: Ctx): void {
  const items = listItems(ctx.paths);
  if (!items.length) console.log('Queue is empty.');
  for (const i of items) {
    const deps = i.dependsOn.length ? ` (after ${i.dependsOn.join(',')})` : '';
    console.log(
      `${i.id}  ${i.status.padEnd(16)} try ${i.attempts}  $${i.costUsd.toFixed(2).padStart(5)}  ${i.title}${deps}${i.specChange ? `  [spec: ${i.specChange}]` : ''}`,
    );
    const last = i.notes.at(-1);
    if (last && ['needs-human', 'ready-for-review'].includes(i.status)) console.log(`        ${last}`);
  }
  console.log(`\nSpend today: $${spendToday(ctx.paths).toFixed(2)} / $${ctx.config.budgets.perDayUsd}`);
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { watch: { type: 'boolean', default: false }, name: { type: 'string' } },
  });
  const [cmd, ...rest] = positionals;
  const root = process.cwd();

  switch (cmd) {
    case 'init': {
      const created = await initFactory(root);
      console.log(created.length ? `Created:\n  ${created.join('\n  ')}` : 'Already initialised.');
      return;
    }
    case 'spec': {
      const ctx = await readyCtx(root);
      const [sub, name, ...more] = rest;
      if (sub === 'list') {
        const specs = listSpecs(ctx);
        if (!specs.length) console.log('No specs yet.');
        for (const s of specs) console.log(`${s.name.padEnd(32)} ${s.status.padEnd(9)} ${s.summary}`);
        return;
      }
      if (sub === 'show') {
        printSpec(loadSpec(ctx, name ?? ''));
        return;
      }
      if (sub === 'approve') {
        const items = await approveSpec(ctx, name ?? '');
        for (const i of items) ctx.log(`[${i.id}] queued: ${i.title}${i.dependsOn.length ? ` (after ${i.dependsOn.join(',')})` : ''}`);
        console.log('Spec approved and queued. Run: factory work');
        return;
      }
      if (sub === 'revise') {
        const feedback = more.join(' ').trim();
        if (!name || !feedback) throw new Error('Usage: factory spec revise <name> "<feedback>"');
        printSpec(await reviseSpec(ctx, name, feedback));
        return;
      }
      const idea = rest.join(' ').trim();
      if (!idea) throw new Error('Usage: factory spec "<idea>" [--name <kebab-name>]');
      ctx.log('Drafting spec...');
      printSpec(await draftSpec(ctx, idea, values.name));
      return;
    }
    case 'intake':
    case 'run': {
      const requirement = rest.join(' ').trim();
      if (!requirement) throw new Error(`Usage: factory ${cmd} "<requirement>"`);
      const ctx = await readyCtx(root);
      if (cmd === 'run' && ctx.config.spec.enabled) {
        ctx.log('Drafting spec...');
        const spec = await draftSpec(ctx, requirement, values.name);
        printSpec(spec);
        if (spec.status !== 'draft' || !ctx.config.spec.autoApprove) return;
        const queued = await approveSpec(ctx, spec.name);
        for (const i of queued) ctx.log(`[${i.id}] queued: ${i.title}`);
        await work(ctx);
        console.log();
        printStatus(ctx);
        return;
      }
      ctx.log('Decomposing requirement...');
      const items = await intake(ctx, requirement);
      for (const i of items) ctx.log(`[${i.id}] queued: ${i.title}${i.dependsOn.length ? ` (after ${i.dependsOn.join(',')})` : ''}`);
      if (cmd === 'run') {
        await work(ctx);
        console.log();
        printStatus(ctx);
      }
      return;
    }
    case 'work': {
      const ctx = await readyCtx(root);
      await work(ctx, { watch: values.watch });
      console.log();
      printStatus(ctx);
      return;
    }
    case 'observe': {
      const ctx = await readyCtx(root);
      if (values.watch) await observe(ctx);
      else {
        const filed = await verifyLive(ctx);
        console.log(filed.length ? `Filed ${filed.length} item(s): ${filed.map((i) => i.id).join(', ')}` : 'No problems found.');
      }
      return;
    }
    case 'retro': {
      const ctx = await readyCtx(root);
      const created = await retro(ctx);
      console.log(created.length ? `${created.length} rule(s) proposed. Review with: factory rules` : 'No new rules proposed.');
      return;
    }
    case 'rules': {
      const ctx = makeCtx(root);
      const [sub, id] = rest;
      if (sub === 'approve' || sub === 'reject') {
        if (!id) throw new Error(`Usage: factory rules ${sub} <R-id>`);
        const p = sub === 'approve' ? approveProposal(ctx, id) : rejectProposal(ctx, id);
        console.log(`${p.id} ${p.status}`);
        return;
      }
      const proposals = listProposals(ctx.paths);
      if (!proposals.length) console.log('No rule proposals yet.');
      const stats = itemStats(ctx.paths);
      for (const p of proposals) {
        console.log(`${p.id}  ${p.status.padEnd(9)} ${p.title}\n        ${p.rule}\n        evidence: ${p.evidence.join(', ') || '-'}`);
        if (p.status === 'approved' && p.decidedAt) {
          const { before, after } = splitAt(stats, p.decidedAt);
          console.log(`        ${formatSummary('before', before)}\n        ${formatSummary('after', after)}`);
        }
      }
      return;
    }
    case 'metrics': {
      const ctx = makeCtx(root);
      const stats = itemStats(ctx.paths);
      console.log(formatSummary('all', summarise(stats)));
      if (stats.length > 6) {
        const sorted = [...stats].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        console.log(formatSummary('earlier', summarise(sorted.slice(0, -5))));
        console.log(formatSummary('last 5', summarise(sorted.slice(-5))));
      }
      return;
    }
    case 'status':
      printStatus(makeCtx(root));
      return;
    case 'approve': {
      const ctx = await readyCtx(root);
      const item = loadItem(ctx.paths, rest[0] ?? '');
      if (item.status !== 'ready-for-review' && item.status !== 'needs-human') {
        throw new Error(`${item.id} is ${item.status}, not ready for review`);
      }
      const result = await mergeItem(ctx, item);
      if (result.status !== 'merged') process.exitCode = 1;
      return;
    }
    case 'reject': {
      const ctx = await readyCtx(root);
      const feedback = rest.slice(1).join(' ').trim();
      if (!feedback) throw new Error('Usage: factory reject <id> "<feedback>"');
      requeueWithFeedback(ctx, loadItem(ctx.paths, rest[0] ?? ''), feedback);
      return;
    }
    case 'logs': {
      const paths = makePaths(root);
      const file = path.join(paths.runs, rest[0] ?? '', 'events.jsonl');
      if (!fs.existsSync(file)) throw new Error(`No log for ${rest[0]}`);
      process.stdout.write(fs.readFileSync(file, 'utf8'));
      return;
    }
    case 'stop': {
      const paths = makePaths(root);
      fs.mkdirSync(paths.dir, { recursive: true });
      fs.writeFileSync(paths.stop, new Date().toISOString());
      console.log('Stop requested. Workers will halt at the next step.');
      return;
    }
    default:
      console.log(HELP);
  }
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    killAll();
    process.exit(130);
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
