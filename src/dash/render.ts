// Draws the dashboard: one row per flag, one column per environment, with
// what the code makes of each flag. Pure: state and size in, text out.

import type { FeatureStateValue } from '../flagsmith/types.js';
import { visibleRows, type Cell, type DashState, type Row } from './model.js';

export interface RenderOptions {
  width: number;
  height: number;
  project: string;
  color: boolean;
}

const ESC = '\u001b[';
function paint(color: boolean) {
  const wrap = (open: string, close: string) => (text: string) => (color ? `${ESC}${open}m${text}${ESC}${close}m` : text);
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    inverse: wrap('7', '27'),
    underline: wrap('4', '24'),
    red: wrap('31', '39'),
    green: wrap('32', '39'),
    yellow: wrap('33', '39'),
    cyan: wrap('36', '39'),
  };
}

/** Visible width, ignoring colour codes. */
const visible = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '').length;
function fit(text: string, width: number): string {
  const plain = text.replace(/\u001b\[[0-9;]*m/g, '');
  if (plain.length > width) return plain.slice(0, Math.max(0, width - 1)) + '…';
  return text + ' '.repeat(width - visible(text));
}

export function cellText(cell: Cell | undefined): string {
  if (!cell) return '–';
  const value = cell.value === null || cell.value === '' ? '' : ` ${formatValue(cell.value)}`;
  return `${cell.enabled ? '●' : '○'}${value}${cell.overrides > 0 ? ` +${cell.overrides}` : ''}`;
}

function formatValue(value: FeatureStateValue): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function codeText(row: Row): string {
  const reads = row.report.references.length;
  if (row.report.mismatches.length > 0) return `✗ ${row.report.mismatches.length} problem${row.report.mismatches.length === 1 ? '' : 's'}`;
  if (row.report.severity === 'error') return '✗ see details';
  return reads === 0 ? 'not read' : `${reads} read${reads === 1 ? '' : 's'}`;
}

export function render(state: DashState, options: RenderOptions): string {
  const c = paint(options.color);
  const rows = visibleRows(state);
  const selected = Math.min(state.row, Math.max(0, rows.length - 1));
  const width = Math.max(60, options.width);
  const envWidth = Math.max(12, Math.min(22, Math.floor((width - 44) / Math.max(1, state.environments.length))));
  const flagWidth = Math.max(16, width - 30 - envWidth * state.environments.length);

  const problems = state.rows.filter((r) => r.report.severity === 'error').length;
  const lines: string[] = [];
  lines.push(`${c.bold('Flagsweep')} ${c.dim('·')} ${options.project} ${c.dim('·')} ${state.rows.length} flags${problems > 0 ? ` ${c.dim('·')} ${c.red(`✗ ${problems} with problems`)}` : ''}${state.filter ? ` ${c.dim('·')} filter: ${c.cyan(state.filter)}` : ''}`);
  lines.push('');
  lines.push(c.dim(fit('FLAG', flagWidth) + ' ' + fit('CODE', 14) + ' ' + fit('STATUS', 13) + state.environments.map((e) => ' ' + fit(e.name.toUpperCase(), envWidth)).join('')));

  // Room for the table: header (3), details (up to 8 when shown), footer (3).
  const room = Math.max(3, options.height - 6 - (state.details ? 9 : 0));
  const start = Math.min(Math.max(0, selected - Math.floor(room / 2)), Math.max(0, rows.length - room));
  rows.slice(start, start + room).forEach((row, i) => {
    const index = start + i;
    const isSelected = index === selected;
    const code = codeText(row);
    const codeCell = code.startsWith('✗') ? c.red(fit(code, 14)) : row.report.references.length === 0 ? c.dim(fit(code, 14)) : fit(code, 14);
    const status = row.report.status;
    const statusCell = status === 'stale' || status === 'concluded' ? c.yellow(fit(status, 13)) : status === 'missing' ? c.red(fit(status, 13)) : fit(status, 13);
    const envCells = state.environments.map((environment, column) => {
      const cell = row.cells.get(environment.id);
      let text = fit(cellText(cell), envWidth);
      text = cell?.enabled ? c.green(text) : c.dim(text);
      if (isSelected && column === state.column) text = c.inverse(text);
      return ' ' + text;
    });
    const name = fit(row.flag, flagWidth);
    lines.push((isSelected ? c.bold(`${name}`) : name) + ' ' + codeCell + ' ' + statusCell + envCells.join(''));
  });
  if (rows.length === 0) lines.push(c.dim(state.filter ? `  Nothing matches "${state.filter}".` : '  No flags.'));

  const current = rows[selected];
  if (state.details && current) {
    lines.push('');
    lines.push(c.bold(current.flag));
    const detail = [
      ...current.report.mismatches.map((m) => c.red(`✗ ${m.file}:${m.line}  ${m.message}`)),
      ...current.report.reasons.map((r) => `· ${r}`),
      ...current.report.references.slice(0, 4).map((r) => c.dim(`  read at ${r.file}:${r.line} ${r.method}()`)),
    ];
    for (const line of detail.slice(0, 7)) lines.push(fit(line, width));
  }

  lines.push('');
  const mode = state.mode;
  if (mode.kind === 'confirm') {
    const { change } = mode;
    const what = change.to.enabled !== change.from.enabled
      ? `${change.to.enabled ? 'Turn on' : 'Turn off'} ${change.flag} in ${change.environment.name}`
      : `Set ${change.flag} in ${change.environment.name} to ${formatValue(change.to.value)}`;
    if (mode.breaks.length > 0) {
      lines.push(c.red(c.bold(`✗ ${what}? It would break the code:`)));
      for (const line of mode.breaks.slice(0, 4)) lines.push(c.red(fit(`  ${line}`, width)));
      lines.push(`${c.bold('Save anyway?')} y / ${c.bold('N')}`);
    } else {
      lines.push(`${c.green('✓ Safe for every read in the code.')} ${c.bold(`${what}?`)} y / ${c.bold('N')}`);
    }
  } else if (mode.kind === 'edit') {
    lines.push(`New value for ${current?.flag} in ${state.environments[state.column]?.name} ${c.dim('(as you would type it in the dashboard; Enter to check, Esc to cancel)')}: ${mode.buffer}▏`);
  } else if (mode.kind === 'filter') {
    lines.push(`Filter: ${mode.buffer}▏ ${c.dim('(Enter to keep, Esc to clear)')}`);
  } else if (state.message) {
    const tone = state.message.tone === 'error' ? c.red : state.message.tone === 'warn' ? c.yellow : c.green;
    lines.push(tone(state.message.text));
  } else {
    lines.push(c.dim('↑↓ flag  ←→ environment  space toggle  e edit value  enter details  / filter  r refresh  q quit'));
  }
  lines.push(c.dim('Every change is checked against the code first, and saved only when you press y.'));
  return lines.map((l) => l.replace(/\s+$/, '')).join('\n');
}
