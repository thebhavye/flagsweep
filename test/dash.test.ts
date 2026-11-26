import { describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { buildRows, reduce, type DashState } from '../src/dash/model.js';
import { render } from '../src/dash/render.js';
import { SnapshotBuilder, daysAgo, ref, scanOf } from './helpers.js';

function setup(): DashState {
  const b = new SnapshotBuilder();
  const discount = b.feature('discount_percent');
  b.everywhere(discount, { value: 10, updated_at: daysAgo(5) });
  const typo = b.feature('search_v2');
  b.everywhere(typo, { enabled: true, updated_at: daysAgo(90) });
  const snapshot = b.build();
  const audit = classify(scanOf([ref('discount_percent'), ref('serch_v2')]), snapshot, {});
  return { rows: buildRows(audit, snapshot), environments: snapshot.environments, row: 0, column: 1, filter: '', mode: { kind: 'browse' }, details: false };
}
const screen = (state: DashState) => render(state, { width: 100, height: 30, project: 'Shop', color: false });

describe('terminal dashboard', () => {
  it('lists problems first, with what the code makes of each flag, per environment', () => {
    const text = screen(setup());
    const lines = text.split('\n');
    expect(lines[0]).toBe('Flagsweep · Shop · 3 flags · ✗ 1 with problems');
    expect(lines.findIndex((l) => l.startsWith('serch_v2'))).toBeLessThan(lines.findIndex((l) => l.startsWith('discount_percent')));
    expect(text).toMatch(/serch_v2\s+✗ see details\s+missing/);
    expect(text).toMatch(/discount_percent\s+1 read\s+live\s+● 10\s+● 10/);
    expect(text).toMatch(/search_v2\s+not read\s+unused/);
  });

  it('toggling asks for a check first, and saves only on y', () => {
    let state = setup();
    state = { ...state, filter: 'discount' };
    const toggled = reduce(state, { name: 'space' });
    expect(toggled.effect).toMatchObject({ kind: 'check', change: { flag: 'discount_percent', from: { enabled: true, value: 10 }, to: { enabled: false, value: 10 } } });
    expect(toggled.effect!.kind === 'check' && toggled.effect.change.environment.name).toBe('Production');

    const change = (toggled.effect as { change: never }).change;
    const confirming: DashState = { ...toggled.state, mode: { kind: 'confirm', change, breaks: ['pricing.py:5  get_integer_value() …'] } };
    expect(screen(confirming)).toContain('✗ Turn off discount_percent in Production? It would break the code:');
    expect(reduce(confirming, { name: 'n' })).toEqual({ state: { ...confirming, mode: { kind: 'browse' }, message: { text: 'Nothing was changed.', tone: 'warn' } } });
    expect(reduce(confirming, { name: 'y' }).effect).toEqual({ kind: 'save', change });
  });

  it('edits a value as typed in the dashboard, and checks it', () => {
    let state = reduce({ ...setup(), filter: 'discount' }, { name: 'e' }).state;
    expect(state.mode).toEqual({ kind: 'edit', buffer: '10' });
    state = reduce(state, { name: 'backspace' }).state;
    state = reduce(state, { name: 'backspace' }).state;
    for (const ch of '12.5') state = reduce(state, { sequence: ch }).state;
    const result = reduce(state, { name: 'return' });
    expect(result.effect).toMatchObject({ kind: 'check', change: { flag: 'discount_percent', typed: '12.5' } });
  });

  it("says why a flag that isn't in Flagsmith can't be toggled, and filters by name or status", () => {
    const state = setup();
    expect(reduce(state, { name: 'space' }).state.message?.text).toMatch(/"serch_v2" isn't in Flagsmith/);
    let filtered = reduce(state, { name: '/' }).state;
    for (const ch of 'unused') filtered = reduce(filtered, { sequence: ch }).state;
    expect(screen(filtered)).toContain('filter: unused');
    expect(screen(filtered)).toMatch(/search_v2/);
    expect(screen(filtered)).not.toMatch(/discount_percent\s/);
  });
});

describe('saving from the dashboard', () => {
  it('saves exactly the confirmed change, and nothing if the flag changed since it was shown', async () => {
    const { saveChange } = await import('../src/dash/index.js');
    const environment = { id: 2, name: 'Production', api_key: 'prod-key', project: 1 };
    let current = { id: 7, enabled: true, feature_state_value: 10 };
    const saved: unknown[] = [];
    const client = {
      listAllFeatureStates: async () => [current],
      updateFeatureState: async (key: string, id: number, patch: unknown) => { saved.push([key, id, patch]); },
    } as never;
    const change = { flag: 'discount_percent', environment, stateId: 7, from: { enabled: true, value: 10 }, to: { enabled: true, value: 13 } };
    expect(await saveChange(change, client)).toBe('Saved: discount_percent in Production is now on 13.');
    expect(saved).toEqual([['prod-key', 7, { enabled: true, feature_state_value: 13 }]]);

    current = { id: 7, enabled: true, feature_state_value: 11 };
    expect(await saveChange(change, client)).toMatch(/changed in Production since you looked. Nothing was saved/);
    expect(saved).toHaveLength(1);
  });
});
