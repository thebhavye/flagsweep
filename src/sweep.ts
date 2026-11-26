// The flag-removal bot: every finished flag removed from the code in one
// pull request, with the evidence for each. It does the work on its own; a
// person reviewing and merging the pull request is the approval. Nothing in
// Flagsmith changes: archiving is a separate step for after the deploy.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, type AuditResult, type FlagReport } from './analyze/classify.js';
import { planClean, renderDiff, type FileChange } from './clean/index.js';

export interface SweptFlag {
  flag: string;
  report: FlagReport;
  /** What every user keeps getting once the flag is gone. */
  outcome: string;
  changes: (FileChange & { root: string })[];
}

export interface SkippedFlag {
  flag: string;
  why: string[];
}

export interface SweepResult {
  swept: SweptFlag[];
  skipped: SkippedFlag[];
}

export interface SweepOptions {
  roots: string[];
  exclude?: string[];
  /** Write each flag's changes to disk before planning the next. Without it, nothing is written. */
  write: boolean;
  /** Only these flags (default: every removable one). */
  only?: string[];
  /** At most this many flags in one pull request, so it stays reviewable. */
  limit?: number;
}

/**
 * Remove every flag the audit says is done. A flag is removed only if every
 * read of it can be rewritten: a flag left half-removed would be worse than
 * one left alone.
 */
export function sweep(audit: AuditResult, options: SweepOptions): SweepResult {
  const result: SweepResult = { swept: [], skipped: [] };
  const wanted = options.only ? new Set(options.only) : undefined;
  const candidates = audit.flags.filter((f) => (f.status === 'stale' || f.status === 'concluded') && f.references.length > 0 && (!wanted || wanted.has(f.flag)));

  for (const report of candidates) {
    if (options.limit !== undefined && result.swept.length >= options.limit) {
      result.skipped.push({ flag: report.flag, why: [`Left for a later pull request (at most ${options.limit} flags per pull request).`] });
      continue;
    }
    if (report.mismatches.length > 0) {
      result.skipped.push({ flag: report.flag, why: [...report.mismatches.map((m) => `\`${m.file}:${m.line}\` ${m.message}`), 'Fix that first.'] });
      continue;
    }
    if (report.blockers.length > 0) {
      result.skipped.push({ flag: report.flag, why: report.blockers });
      continue;
    }
    if (!report.resolved) {
      result.skipped.push({ flag: report.flag, why: ["Flagsmith doesn't give it one value for everyone."] });
      continue;
    }

    const plans = options.roots.map((root) => ({ root, plan: planClean(root, report.flag, report.resolved!, { exclude: options.exclude }) }));
    const refusals = plans.flatMap(({ plan }) => plan.refusals.map((r) => `\`${r.file}:${r.line}\` can't be rewritten automatically: ${r.reason}`));
    const changes = plans.flatMap(({ root, plan }) => plan.changes.map((c) => ({ ...c, root })));
    if (refusals.length > 0) {
      result.skipped.push({ flag: report.flag, why: refusals });
      continue;
    }
    if (changes.length === 0) continue;

    if (options.write) {
      for (const change of changes) {
        const file = path.join(change.root, change.file);
        if (readFileSync(file, 'utf8') !== change.before) throw new Error(`${change.file} changed while the sweep ran; nothing more written.`);
        writeFileSync(file, change.after);
      }
    }
    const state = report.resolved;
    const outcome = state.variant ? `the winning variant "${state.variant}" (${describe(state)})` : describe(state);
    result.swept.push({ flag: report.flag, report, outcome, changes });
  }
  return result;
}

const MARKER = '<!-- flagsweep:sweep -->';

/** The pull request's title and description. */
export function renderSweep(result: SweepResult, options: { roots: string[]; showDiffs?: boolean } = { roots: [] }): { title: string; body: string } {
  const n = result.swept.length;
  const title = n === 1
    ? `Remove the finished feature flag ${result.swept[0]!.flag}`
    : `Remove ${n} finished feature flags`;
  const label = (change: { root: string; file: string }) => (options.roots.length > 1 ? `${path.basename(change.root)}/${change.file}` : change.file);

  const lines = [
    MARKER,
    `Flagsweep checked every flag against Flagsmith and found ${n === 1 ? 'one that is' : `${n} that are`} finished. `
      + 'Each one is removed from the code so that **every user keeps getting exactly what they get today**; '
      + 'for a concluded experiment, everyone gets the winning variant.',
    '',
    'Merging this pull request is the approval. Nothing changes in Flagsmith until someone archives the flags after the deploy.',
    '',
  ];
  for (const swept of result.swept) {
    const files = swept.changes.length;
    lines.push(`### \`${swept.flag}\`: everyone gets ${swept.outcome}`, '');
    for (const reason of swept.report.reasons) lines.push(`- ${reason}`);
    lines.push(`- ${files} file${files === 1 ? '' : 's'} changed: ${swept.changes.map((c) => `\`${label(c)}\``).join(', ')}`);
    const removed = swept.changes.flatMap((c) => c.removed);
    if (removed.length > 0) lines.push(`- Also removed, now unused: ${removed.map((r) => `\`${r}\``).join(', ')}`);
    if (options.showDiffs) {
      lines.push('', '<details><summary>Diff</summary>', '', '```diff');
      for (const change of swept.changes) lines.push(renderDiff({ ...change, file: label(change) }).trimEnd());
      lines.push('```', '', '</details>');
    }
    lines.push('');
  }
  if (result.skipped.length > 0) {
    lines.push('### Not removed', '');
    for (const skipped of result.skipped) lines.push(`- \`${skipped.flag}\`: ${skipped.why.join(' ')}`);
    lines.push('');
  }
  lines.push(
    '### After merging and deploying',
    '',
    'Archive the flags in Flagsmith. Flagsweep refuses if any of them is still being evaluated:',
    '',
    '```sh',
    ...result.swept.map((s) => `npx flagsweep archive ${s.flag}`),
    '```',
  );
  return { title, body: lines.join('\n') + '\n' };
}
