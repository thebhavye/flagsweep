// `flagsweep dash`: a terminal dashboard for every flag across environments.
// Toggling or editing a value is checked against the code first (the same
// check as the guard and `flagsweep check`), and saved only on a "y".

import { emitKeypressEvents } from 'node:readline';
import { classify } from '../analyze/classify.js';
import { dashboardValue } from '../analyze/contract.js';
import { fetchSnapshot } from '../analyze/snapshot.js';
import type { ResolvedConfig } from '../config.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { plainValue } from '../flagsmith/types.js';
import { fetchFlagState, previewChange } from '../guard/preview.js';
import { scanAll } from '../scan/index.js';
import { buildRows, reduce, type Change, type DashState, type Effect } from './model.js';
import { render } from './render.js';

export interface DashOptions {
  config: ResolvedConfig;
  client: FlagsmithClient;
  projectId: number;
}

/** Check a change against the code: the lines it would break, or none. */
export async function checkChange(change: Change, options: DashOptions): Promise<{ change: Change; breaks: string[] }> {
  const value = change.typed === undefined ? change.to.value : dashboardValue(change.typed);
  const resolved: Change = { ...change, to: { enabled: change.to.enabled, value } };
  const references = scanAll(options.config.roots, { exclude: options.config.exclude }).references.filter((r) => r.flag === change.flag);
  if (references.length === 0) return { change: resolved, breaks: [] };
  const state = await fetchFlagState(options.client, options.projectId, change.flag, options.config.ignoreEnvironments);
  if (!state || !state.environments.some((e) => e.id === change.environment.id)) return { change: resolved, breaks: [] };
  const verdict = previewChange(references, state, { environment: change.environment, enabled: resolved.to.enabled, value });
  return { change: resolved, breaks: verdict.introduced.map((m) => `${m.file}:${m.line}  ${m.message}`) };
}

/** Save a confirmed change, unless someone else changed the flag since it was shown. */
export async function saveChange(change: Change, client: FlagsmithClient): Promise<string> {
  const current = (await client.listAllFeatureStates(change.environment.id)).find((s) => s.id === change.stateId);
  if (!current || current.enabled !== change.from.enabled || plainValue(current.feature_state_value) !== change.from.value) {
    return `${change.flag} changed in ${change.environment.name} since you looked. Nothing was saved; press r to refresh.`;
  }
  await client.updateFeatureState(change.environment.api_key, change.stateId, { enabled: change.to.enabled, feature_state_value: change.to.value });
  return `Saved: ${change.flag} in ${change.environment.name} is now ${change.to.enabled ? 'on' : 'off'}${change.to.value === null || change.to.value === '' ? '' : ` ${JSON.stringify(change.to.value)}`}.`;
}

export async function runDashboard(options: DashOptions): Promise<void> {
  const { config, client, projectId } = options;
  const out = process.stdout;
  const stdin = process.stdin;
  if (!stdin.isTTY || !out.isTTY) throw new Error('flagsweep dash needs an interactive terminal. For scripts, use flagsweep audit.');

  let project = '';
  const load = async (previous?: DashState): Promise<DashState> => {
    const snapshot = await fetchSnapshot(client, projectId);
    const audit = classify(scanAll(config.roots, { exclude: config.exclude }), snapshot, { staleDays: config.staleDays, ignoreEnvironments: config.ignoreEnvironments, threshold: config.threshold });
    project = snapshot.project.name;
    const production = snapshot.environments.findIndex((e) => /prod/i.test(e.name));
    return {
      rows: buildRows(audit, snapshot),
      environments: snapshot.environments,
      row: previous?.row ?? 0,
      column: previous?.column ?? Math.max(0, production),
      filter: previous?.filter ?? '',
      mode: { kind: 'browse' },
      details: previous?.details ?? false,
      message: previous?.message,
    };
  };

  out.write('Loading flags and scanning the code…\n');
  let state = await load();
  const draw = () => out.write(`\u001b[H\u001b[2J${render(state, { width: out.columns ?? 100, height: out.rows ?? 30, project, color: true })}`);
  const restore = () => {
    if (stdin.isTTY) stdin.setRawMode(false);
    out.write('\u001b[?25h\u001b[?1049l');
  };

  out.write('\u001b[?1049h\u001b[?25l');
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  out.on('resize', draw);
  draw();

  let busy = false;
  const run = async (effect: Effect) => {
    busy = true;
    try {
      if (effect.kind === 'quit') {
        restore();
        process.exit(0);
      }
      if (effect.kind === 'refresh') {
        state = await load({ ...state, message: { text: 'Refreshed.', tone: 'ok' } });
      } else if (effect.kind === 'check') {
        const { change, breaks } = await checkChange(effect.change, options);
        state = { ...state, mode: { kind: 'confirm', change, breaks }, message: undefined };
      } else if (effect.kind === 'save') {
        const result = await saveChange(effect.change, client);
        state = await load({ ...state, message: { text: result, tone: result.startsWith('Saved') ? 'ok' : 'warn' } });
      }
    } catch (error) {
      state = { ...state, mode: { kind: 'browse' }, message: { text: (error as Error).message, tone: 'error' } };
    } finally {
      busy = false;
      draw();
    }
  };

  await new Promise<void>(() => {
    stdin.on('keypress', (_text: string, key: { name?: string; sequence?: string; ctrl?: boolean }) => {
      if (busy) return;
      const next = reduce(state, key ?? {});
      state = next.state;
      draw();
      if (next.effect) void run(next.effect);
    });
  });
}
