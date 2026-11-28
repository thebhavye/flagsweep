import pc from 'picocolors';
import type { AuditResult, FlagReport, FlagStatus } from '../analyze/classify.js';
import type { ScanResult } from '../scan/types.js';

const LABEL: Record<FlagStatus, (s: string) => string> = {
  missing: (s) => pc.bgRed(pc.white(s)),
  archived: (s) => pc.bgRed(pc.white(s)),
  stale: (s) => pc.bgYellow(pc.black(s)),
  concluded: (s) => pc.bgMagenta(pc.white(s)),
  unused: (s) => pc.bgYellow(pc.black(s)),
  unverified: (s) => pc.bgBlue(pc.white(s)),
  experimenting: (s) => pc.bgCyan(pc.black(s)),
  permanent: (s) => pc.bgWhite(pc.black(s)),
  live: (s) => pc.bgGreen(pc.black(s)),
};

const HEADINGS: [string, (f: FlagReport) => boolean][] = [
  ['Broken: the code and Flagsmith disagree', (f) => f.severity === 'error'],
  ['Ready to remove', (f) => (f.status === 'stale' || f.status === 'concluded') && f.mismatches.length === 0],
  ['Not read anywhere in this repository', (f) => f.status === 'unused' || f.status === 'unverified'],
  ['In use', (f) => f.severity === 'ok'],
];

export interface TerminalOptions {
  /** Show every flag, including healthy ones. */
  verbose?: boolean;
  /** References listed per flag. */
  maxReferences?: number;
}

export function renderAudit(audit: AuditResult, options: TerminalOptions = {}): string {
  const lines: string[] = [];
  const maxRefs = options.maxReferences ?? 3;

  lines.push(pc.bold(`Flagsweep audit · project "${audit.project.name}"`));
  lines.push(pc.dim(`Environments checked: ${audit.environments.join(', ') || 'none'} · stale after ${audit.staleDays} days`));
  lines.push('');

  const setup = audit.setup ?? [];
  if (setup.length > 0) {
    lines.push(pc.bold(`Experiments can't measure: SDK setup (${setup.length})`));
    for (const s of setup) {
      lines.push(pc.red(`  ✗ ${s.file}:${s.line}  ${s.message}`));
      lines.push(pc.dim(`    ${s.hint}`));
    }
    lines.push('');
  }

  for (const [heading, predicate] of HEADINGS) {
    const group = audit.flags.filter(predicate);
    if (group.length === 0) continue;
    const collapsed = heading === 'In use' && !options.verbose;
    lines.push(pc.bold(`${heading} (${group.length})`));
    if (collapsed) {
      lines.push(pc.dim(`  ${group.map((f) => f.flag).join(', ')}`));
      lines.push(pc.dim('  Run with --verbose for details.'));
      lines.push('');
      continue;
    }
    for (const flag of group) {
      const mismatch = flag.mismatches.length > 0 ? pc.bgRed(pc.white(' MISMATCH ')) + ' ' : '';
      const badge = mismatch + LABEL[flag.status](` ${flag.status.toUpperCase()} `);
      const refs = flag.references.length > 0 ? pc.dim(` · ${flag.references.length} ref${flag.references.length === 1 ? '' : 's'}`) : '';
      const stage = flag.lifecycleStage ? pc.dim(` · Flagsmith stage: ${flag.lifecycleStage}`) : '';
      lines.push(`  ${badge} ${pc.bold(flag.flag)}${refs}${stage}`);
      for (const m of flag.mismatches) {
        lines.push(pc.red(`      ✗ ${m.file}:${m.line}  ${m.message}`));
        if (m.hint) lines.push(pc.dim(`        ${m.hint}`));
      }
      for (const reason of flag.reasons) lines.push(`      ${reason}`);
      for (const blocker of flag.blockers) lines.push(pc.yellow(`      ! ${blocker}`));
      for (const ref of flag.references.slice(0, maxRefs)) lines.push(pc.dim(`      ${ref.file}:${ref.line}  ${ref.snippet}`));
      if (flag.references.length > maxRefs) lines.push(pc.dim(`      … and ${flag.references.length - maxRefs} more`));
    }
    lines.push('');
  }

  if (audit.dynamic.length > 0) {
    lines.push(pc.bold(`Reads with a runtime flag name (${audit.dynamic.length})`));
    for (const d of audit.dynamic.slice(0, 10)) lines.push(pc.dim(`  ${d.file}:${d.line}  ${d.method}(${d.expression})`));
    lines.push('');
  }
  for (const error of audit.scanErrors) lines.push(pc.red(`  could not scan ${error.file}: ${error.message}`));
  for (const warning of audit.warnings) lines.push(pc.yellow(`  ⚠ ${warning}`));

  const c = audit.counts;
  // The same count as the "Broken" heading: missing, archived and mismatched flags together.
  const broken = audit.flags.filter(HEADINGS[0]![1]).length;
  lines.push('');
  lines.push(
    [
      broken > 0 ? pc.red(`${broken} broken`) : null,
      setup.length > 0 ? pc.red(`${setup.length} setup`) : null,
      c.stale > 0 ? pc.yellow(`${c.stale} stale`) : null,
      c.concluded > 0 ? pc.magenta(`${c.concluded} concluded`) : null,
      c.unused > 0 ? pc.yellow(`${c.unused} unused`) : null,
      c.unverified > 0 ? pc.blue(`${c.unverified} unverified`) : null,
      pc.green(`${c.live + c.experimenting + c.permanent} in use`),
    ].filter(Boolean).join(pc.dim(' · ')),
  );
  return lines.join('\n');
}

export function renderScan(result: ScanResult): string {
  const byFlag = new Map<string, number>();
  for (const ref of result.references) byFlag.set(ref.flag, (byFlag.get(ref.flag) ?? 0) + 1);
  const lines = [pc.bold(`Scanned ${result.files} files: ${result.references.length} references to ${byFlag.size} flags`)];
  for (const [flag, count] of [...byFlag].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`  ${flag} ${pc.dim(`(${count})`)}`);
  if (result.dynamic.length > 0) lines.push(pc.yellow(`  ${result.dynamic.length} read(s) use a runtime flag name`));
  for (const error of result.errors) lines.push(pc.red(`  could not scan ${error.file}: ${error.message}`));
  return lines.join('\n');
}
