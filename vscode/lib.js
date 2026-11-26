// Turns `flagsweep audit --json` into what the editor shows: a line above
// each flag read with its live values, an underline where the code and
// Flagsmith disagree, and hover text. No VS Code API here, so it's testable.
'use strict';

const show = (cell) => {
  if (!cell) return '–';
  const value = cell.value === null || cell.value === '' ? '' : ` ${typeof cell.value === 'string' ? JSON.stringify(cell.value) : cell.value}`;
  return `${cell.enabled ? '●' : '○'}${value}${cell.overrides > 0 ? ` +${cell.overrides} override${cell.overrides === 1 ? '' : 's'}` : ''}`;
};

/**
 * @param {object} audit parsed `flagsweep audit --json`
 * @returns {{ lenses: {file: string, line: number, text: string}[], diagnostics: {file: string, line: number, severity: 'error'|'warning'|'info', message: string}[], hovers: {file: string, line: number, markdown: string}[], summary: string }}
 */
function fromAudit(audit) {
  const lenses = [];
  const diagnostics = [];
  const hovers = [];
  const values = audit.values ?? {};
  for (const flag of audit.flags ?? []) {
    const cells = values[flag.flag] ?? {};
    const environments = Object.keys(cells);
    const live = environments.length > 0
      ? environments.map((e) => `${e}: ${show(cells[e])}`).join('  ·  ')
      : flag.status === 'missing' ? 'not in Flagsmith: always off' : 'not in Flagsmith';
    const label = `${flag.flag}  ${live}  ·  ${flag.status}`;
    const lines = [`**${flag.flag}** · ${flag.status}`, ''];
    for (const e of environments) lines.push(`- ${e}: \`${show(cells[e])}\``);
    if (environments.length) lines.push('');
    for (const m of flag.mismatches ?? []) lines.push(`❌ \`${m.file}:${m.line}\` ${m.message}${m.hint ? ` _${m.hint}_` : ''}`);
    for (const r of (flag.reasons ?? []).slice(0, 3)) lines.push(`- ${r}`);
    for (const b of flag.blockers ?? []) lines.push(`- ⚠ ${b}`);
    const markdown = lines.join('\n');

    const seen = new Set();
    for (const ref of flag.references ?? []) {
      const key = `${ref.file}:${ref.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lenses.push({ file: ref.file, line: ref.line, text: label });
      hovers.push({ file: ref.file, line: ref.line, markdown });
      const here = (flag.mismatches ?? []).filter((m) => m.file === ref.file && m.line === ref.line);
      for (const m of here) diagnostics.push({ file: m.file, line: m.line, severity: m.kind === 'exposure' ? 'warning' : 'error', message: `${flag.flag}: ${m.message}${m.hint ? `\n${m.hint}` : ''}` });
      if (here.length === 0 && flag.status === 'missing') diagnostics.push({ file: ref.file, line: ref.line, severity: 'error', message: `${flag.flag} isn't in Flagsmith, so it is always off.${flag.reasons?.[0] ? ` ${flag.reasons[0]}` : ''}` });
      if (here.length === 0 && (flag.status === 'stale' || flag.status === 'concluded')) diagnostics.push({ file: ref.file, line: ref.line, severity: 'info', message: `${flag.flag} is ${flag.status}: ${(flag.reasons ?? [])[0] ?? 'it can be removed'} Run "flagsweep clean ${flag.flag}" to remove it.` });
    }
    // Mismatches at places that aren't reads of this flag (another flag's line, a comparison) still get shown.
    for (const m of flag.mismatches ?? []) {
      if (!seen.has(`${m.file}:${m.line}`)) diagnostics.push({ file: m.file, line: m.line, severity: m.kind === 'exposure' ? 'warning' : 'error', message: `${flag.flag}: ${m.message}` });
    }
  }
  const problems = (audit.flags ?? []).filter((f) => f.severity === 'error').length;
  const summary = problems > 0 ? `$(error) Flagsweep: ${problems} flag${problems === 1 ? '' : 's'} with problems` : `$(check) Flagsweep: ${(audit.flags ?? []).length} flags`;
  return { lenses, diagnostics, hovers, summary };
}

module.exports = { fromAudit, show };
