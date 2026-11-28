import type { AuditResult, FlagReport } from '../analyze/classify.js';
import { describe, percent } from '../analyze/classify.js';
import type { FlagReference } from '../scan/types.js';

/** Hidden marker so a CI job can find and update its earlier comment instead of adding another. */
export const COMMENT_MARKER = '<!-- flagsweep-report -->';

export interface MarkdownOptions {
  /** Web URL of the repository, to link each reference to its line. */
  repositoryUrl?: string;
  /** Commit the links point at. */
  revision?: string;
  /** References listed per flag. */
  maxReferences?: number;
}

/** The audit as GitHub-flavoured Markdown, for a pull request comment or a job summary. */
export function renderMarkdown(audit: AuditResult, options: MarkdownOptions = {}): string {
  const max = options.maxReferences ?? 3;
  const link = (ref: Pick<FlagReference, 'file' | 'line'>) => {
    const where = `${ref.file}:${ref.line}`;
    // Links need a real commit; outside git the revision is "uncommitted".
    if (!options.repositoryUrl || !options.revision || options.revision === 'uncommitted') return `\`${where}\``;
    return `[\`${where}\`](${options.repositoryUrl}/blob/${options.revision}/${encodeURI(ref.file)}#L${ref.line})`;
  };
  const refs = (flag: FlagReport) => {
    const shown = flag.references.slice(0, max).map(link).join(', ');
    const more = flag.references.length > max ? ` and ${flag.references.length - max} more` : '';
    return shown ? shown + more : '—';
  };

  const c = audit.counts;
  const broken = audit.flags.filter((f) => f.severity === 'error');
  const removable = audit.flags.filter((f) => (f.status === 'stale' || f.status === 'concluded') && f.mismatches.length === 0);
  const unused = audit.flags.filter((f) => f.status === 'unused' || f.status === 'unverified');
  const inUse = audit.flags.filter((f) => f.severity === 'ok');

  const lines: string[] = [COMMENT_MARKER, '## 🧹 Flagsweep', ''];
  const headline = [
    broken.length > 0 ? `**${broken.length} broken**` : null,
    c.stale > 0 ? `${c.stale} stale` : null,
    c.concluded > 0 ? `${c.concluded} with a winning experiment` : null,
    c.unused + c.unverified > 0 ? `${c.unused + c.unverified} not read here` : null,
    `${inUse.length} in use`,
  ].filter(Boolean).join(' · ');
  lines.push(`Project **${escape(audit.project.name)}** · ${headline}`, '');

  const setup = audit.setup ?? [];
  if (setup.length > 0) {
    lines.push("### ❌ Experiments can't measure: SDK setup", '');
    lines.push('| Where | Problem | Fix |', '|---|---|---|');
    for (const s of setup) lines.push(`| \`${s.file}:${s.line}\` | ${escape(s.message)} | ${escape(s.hint)} |`);
    lines.push('');
  }

  if (broken.length > 0) {
    lines.push('### ❌ The code and Flagsmith disagree', '', 'This code silently does something nobody configured in Flagsmith.', '');
    lines.push('| Flag | Problem | Where |', '|---|---|---|');
    for (const flag of broken) {
      if (flag.mismatches.length === 0) {
        lines.push(`| \`${flag.flag}\` | ${escape(flag.reasons.join(' '))} | ${refs(flag)} |`);
        continue;
      }
      for (const m of flag.mismatches) {
        const problem = escape(m.message) + (m.hint ? `<br><sub>${escape(m.hint)}</sub>` : '');
        lines.push(`| \`${flag.flag}\` | ${problem} | ${link(m)} |`);
      }
    }
    lines.push('');
  }

  if (removable.length > 0) {
    lines.push('### 🧹 Ready to remove from code', '');
    lines.push('| Flag | Why | Everyone gets | Where | |', '|---|---|---|---|---|');
    for (const flag of removable) {
      const why = flag.status === 'concluded' && flag.experiment?.verdict.kind === 'winner'
        ? `Experiment “${escape(flag.experiment.name)}”: **${flag.experiment.verdict.variant}** won (${percent(flag.experiment.verdict.chanceToWin)} chance)`
        : `Same for every user, unchanged for ${flag.idleDays ?? '?'} days`;
      const blocked = flag.blockers.length > 0 ? `<br>⚠️ ${escape(flag.blockers.join(' '))}` : '';
      const gets = flag.resolved ? escape(describe(flag.resolved)) : '—';
      lines.push(`| \`${flag.flag}\` | ${why}${blocked} | ${gets} | ${refs(flag)} | \`npx flagsweep clean ${flag.flag}\` |`);
    }
    lines.push('');
  }

  if (unused.length > 0) {
    lines.push('<details><summary>🗄️ ' + `${unused.length} flag${unused.length === 1 ? '' : 's'} in Flagsmith not read in this repository` + '</summary>', '');
    for (const flag of unused) {
      const note = flag.status === 'unverified' ? ' (some reads here use a runtime name, so not certain)' : '';
      lines.push(`- \`${flag.flag}\`${note}`);
    }
    lines.push('', '</details>', '');
  }

  if (inUse.length > 0) {
    lines.push(`<details><summary>✅ ${inUse.length} in use</summary>`, '');
    for (const flag of inUse) lines.push(`- \`${flag.flag}\` — ${escape(flag.reasons[0] ?? flag.status)}`);
    lines.push('', '</details>', '');
  }

  for (const warning of audit.warnings) lines.push(`> ⚠️ ${escape(warning)}`);
  if (audit.warnings.length > 0) lines.push('');
  lines.push(`<sub>Checked ${audit.environments.join(', ') || 'no environments'} · stale after ${audit.staleDays} days · Flagsweep</sub>`);
  return lines.join('\n');
}

/** Keep flag reasons from breaking a table cell. */
function escape(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
