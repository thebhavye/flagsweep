// The dashboard's data and keyboard logic, with no terminal I/O, so it can
// be tested: rows built from an audit and a snapshot, and a reducer that
// turns a key into the next state plus, at most, one change to save.

import type { AuditResult, FlagReport } from '../analyze/classify.js';
import type { Snapshot } from '../analyze/snapshot.js';
import type { Environment, FeatureStateValue } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';

export interface Cell {
  enabled: boolean;
  value: FeatureStateValue;
  /** The environment-default feature state, which a toggle or edit changes. */
  stateId?: number;
  /** Segment and identity overrides in this environment. */
  overrides: number;
}

export interface Row {
  flag: string;
  report: FlagReport;
  /** environment id → its default state; missing when the flag isn't in Flagsmith. */
  cells: Map<number, Cell>;
}

export function buildRows(audit: AuditResult, snapshot: Snapshot): Row[] {
  const rows: Row[] = [];
  for (const report of audit.flags) {
    const feature = snapshot.features.find((f) => f.name === report.flag);
    const cells = new Map<number, Cell>();
    if (feature) {
      for (const environment of snapshot.environments) {
        const states = (snapshot.states.get(environment.id) ?? []).filter((s) => s.feature === feature.id);
        const base = states.find((s) => s.identity === null && s.feature_segment === null);
        if (base) cells.set(environment.id, { enabled: base.enabled, value: plainValue(base.feature_state_value), stateId: base.id, overrides: states.length - 1 });
      }
    }
    rows.push({ flag: report.flag, report, cells });
  }
  // Problems first, then what can be removed, then the rest by name.
  const rank = (r: Row) => (r.report.severity === 'error' ? 0 : r.report.severity === 'action' ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || a.flag.localeCompare(b.flag));
}

/** A change the person asked for, not yet checked or saved. */
export interface Change {
  flag: string;
  environment: Environment;
  stateId: number;
  from: { enabled: boolean; value: FeatureStateValue };
  to: { enabled: boolean; value: FeatureStateValue };
  /** The text typed, for an edit: kept to show how the dashboard stores it. */
  typed?: string;
}

export type Mode =
  | { kind: 'browse' }
  | { kind: 'filter'; buffer: string }
  | { kind: 'edit'; buffer: string }
  /** A checked change, waiting for y/n. `breaks` lists what it would break. */
  | { kind: 'confirm'; change: Change; breaks: string[] };

export interface DashState {
  rows: Row[];
  environments: Environment[];
  row: number;
  column: number;
  filter: string;
  mode: Mode;
  /** One line of feedback: what was saved, refused, or went wrong. */
  message?: { text: string; tone: 'ok' | 'warn' | 'error' };
  /** Show the selected flag's details below the table. */
  details: boolean;
}

export function visibleRows(state: Pick<DashState, 'rows' | 'filter'>): Row[] {
  const filter = state.filter.toLowerCase();
  return filter ? state.rows.filter((r) => r.flag.toLowerCase().includes(filter) || r.report.status.includes(filter)) : state.rows;
}

export interface Key {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
}

/** What a key asks the outside world for: a change to check, one to save, a refresh, or to quit. */
export type Effect =
  | { kind: 'check'; change: Change }
  | { kind: 'save'; change: Change }
  | { kind: 'refresh' }
  | { kind: 'quit' };

export function reduce(state: DashState, key: Key): { state: DashState; effect?: Effect } {
  const rows = visibleRows(state);
  const current = rows[Math.min(state.row, rows.length - 1)];
  const environment = state.environments[state.column];
  const mode = state.mode;
  if (key.ctrl && key.name === 'c') return { state, effect: { kind: 'quit' } };

  if (mode.kind === 'filter' || mode.kind === 'edit') {
    if (key.name === 'escape') return { state: { ...state, mode: { kind: 'browse' }, message: undefined } };
    if (key.name === 'backspace') return { state: { ...state, mode: { ...mode, buffer: mode.buffer.slice(0, -1) }, ...(mode.kind === 'filter' ? { filter: mode.buffer.slice(0, -1), row: 0 } : {}) } };
    if (key.name === 'return') {
      if (mode.kind === 'filter') return { state: { ...state, mode: { kind: 'browse' } } };
      const cell = current && environment ? current.cells.get(environment.id) : undefined;
      if (!current || !environment || !cell?.stateId) return { state: { ...state, mode: { kind: 'browse' } } };
      const change: Change = { flag: current.flag, environment, stateId: cell.stateId, from: { enabled: cell.enabled, value: cell.value }, to: { enabled: cell.enabled, value: cell.value }, typed: mode.buffer };
      return { state: { ...state, mode: { kind: 'browse' }, message: { text: 'Checking against the code…', tone: 'ok' } }, effect: { kind: 'check', change } };
    }
    const char = key.sequence && key.sequence.length === 1 && key.sequence >= ' ' ? key.sequence : '';
    if (!char) return { state };
    const buffer = mode.buffer + char;
    return { state: { ...state, mode: { ...mode, buffer }, ...(mode.kind === 'filter' ? { filter: buffer, row: 0 } : {}) } };
  }

  if (mode.kind === 'confirm') {
    if (key.name === 'y') {
      return { state: { ...state, mode: { kind: 'browse' }, message: { text: `Saving ${mode.change.flag} in ${mode.change.environment.name}…`, tone: 'ok' } }, effect: { kind: 'save', change: mode.change } };
    }
    return { state: { ...state, mode: { kind: 'browse' }, message: { text: 'Nothing was changed.', tone: 'warn' } } };
  }

  switch (key.name) {
    case 'q':
      return { state, effect: { kind: 'quit' } };
    case 'up':
    case 'k':
      return { state: { ...state, row: Math.max(0, state.row - 1), message: undefined } };
    case 'down':
    case 'j':
      return { state: { ...state, row: Math.min(rows.length - 1, state.row + 1), message: undefined } };
    case 'left':
    case 'h':
      return { state: { ...state, column: Math.max(0, state.column - 1), message: undefined } };
    case 'right':
    case 'l':
      return { state: { ...state, column: Math.min(state.environments.length - 1, state.column + 1), message: undefined } };
    case 'return':
      return { state: { ...state, details: !state.details } };
    case 'r':
      return { state: { ...state, message: { text: 'Refreshing…', tone: 'ok' } }, effect: { kind: 'refresh' } };
    case '/':
      return { state: { ...state, mode: { kind: 'filter', buffer: state.filter } } };
    case 'escape':
      return { state: { ...state, filter: '', row: 0, message: undefined } };
    case 'space':
    case 'e': {
      if (!current || !environment) return { state };
      const cell = current.cells.get(environment.id);
      if (!cell?.stateId) return { state: { ...state, message: { text: `"${current.flag}" isn't in Flagsmith${current.cells.size ? ` ${environment.name}` : ''}: nothing to change.`, tone: 'warn' } } };
      if (environment.use_v2_feature_versioning) return { state: { ...state, message: { text: `${environment.name} uses feature versioning: change it in the dashboard.`, tone: 'warn' } } };
      if (key.name === 'e') return { state: { ...state, mode: { kind: 'edit', buffer: cell.value === null ? '' : String(cell.value) } } };
      const change: Change = { flag: current.flag, environment, stateId: cell.stateId, from: { enabled: cell.enabled, value: cell.value }, to: { enabled: !cell.enabled, value: cell.value } };
      return { state: { ...state, message: { text: 'Checking against the code…', tone: 'ok' } }, effect: { kind: 'check', change } };
    }
    default:
      return { state };
  }
}
