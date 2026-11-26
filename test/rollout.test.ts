import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { applyRollout, percentageOf, percentageRules, planRollout, renderRolloutPlan } from '../src/rollout/plan.js';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function codebase(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-rollout-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}
const READS = { 'src/checkout.ts': "import flagsmith from 'flagsmith';\nexport const wrap = () => flagsmith.hasFeature('gift_wrap');\n" };

/** A stand-in Flagsmith holding one flag's rollout, recording every write. */
function flagsmith(options: { exists?: boolean; percent?: number; defaultOn?: boolean } = {}) {
  const writes: string[] = [];
  const production = { id: 2, name: 'Production', api_key: 'prod-key', project: 1 };
  const segment = options.percent !== undefined ? { id: 9, name: 'gift_wrap-rollout', feature: 5, rules: percentageRules(options.percent) } : undefined;
  const client = {
    listEnvironments: async () => [production],
    listFeatures: async () => (options.exists === false ? [] : [{ id: 5, name: 'gift_wrap', multivariate_options: [] }]),
    getProject: async () => ({ id: 1, use_edge_identities: false }),
    listAllFeatureStates: async () => (options.exists === false ? [] : [
      { id: 50, feature: 5, enabled: options.defaultOn ?? false, feature_state_value: null, identity: null, feature_segment: null, multivariate_feature_state_values: [] },
      ...(segment ? [{ id: 51, feature: 5, enabled: true, feature_state_value: null, identity: null, feature_segment: 90, multivariate_feature_state_values: [] }] : []),
    ]),
    listSegmentsWithRules: async () => (segment ? [segment] : []),
    listFeatureSegments: async () => (segment ? [{ id: 90, segment: 9, priority: 0 }] : []),
    createFeature: async (_p: number, f: { name: string }) => { writes.push(`create flag ${f.name}`); return { id: 5, name: f.name }; },
    createSegment: async (_p: number, s: { name: string; rules: never }) => { writes.push(`create segment ${s.name} at ${percentageOf(s)}%`); return { id: 9, ...s }; },
    updateSegment: async (_p: number, id: number, s: { rules: never }) => { writes.push(`segment ${id} to ${percentageOf(s)}%`); return { id, ...s }; },
    deleteSegment: async (_p: number, id: number) => { writes.push(`delete segment ${id}`); },
    createSegmentOverride: async (key: string, _f: number, segmentId: number, enabled: boolean) => { writes.push(`override segment ${segmentId} ${enabled ? 'on' : 'off'} in ${key}`); },
    updateFeatureState: async (key: string, id: number, patch: { enabled: boolean }) => { writes.push(`default ${id} ${patch.enabled ? 'on' : 'off'} in ${key}`); },
  } as unknown as FlagsmithClient;
  return { client, writes };
}

describe('gradual rollout', () => {
  it('reads and writes a percentage split on the identity key, which Flagsmith requires', () => {
    expect(percentageRules(25)).toEqual([{ type: 'ALL', rules: [{ type: 'ANY', conditions: [{ operator: 'PERCENTAGE_SPLIT', property: '$.identity.key', value: '25' }] }] }]);
    expect(percentageOf({ rules: percentageRules(25) })).toBe(25);
  });

  it('refuses to roll out a flag no code reads', async () => {
    const { client } = flagsmith({ exists: false });
    const plan = await planRollout({ flag: 'gift_wrap', environment: 'Production', percent: 5 }, { client, projectId: 1, scan: scan(codebase({ 'src/other.ts': 'export {};\n' })) });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.problems[0]).toMatch(/Nothing in the code reads "gift_wrap"/);
  });

  it('first step: creates the flag, a 5% segment, and turns it on for that segment', async () => {
    const { client, writes } = flagsmith({ exists: false });
    const plan = await planRollout({ flag: 'gift_wrap', environment: 'Production', percent: 5 }, { client, projectId: 1, scan: scan(codebase(READS)) });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.problems).toEqual([]);
    expect(renderRolloutPlan(plan)).toContain('0% → 5% of users');
    await applyRollout(plan, client, 1);
    expect(writes).toEqual(['create flag gift_wrap', 'create segment gift_wrap-rollout at 5%', 'override segment 9 on in prod-key']);
  });

  it('next step moves the percentage; 0 rolls back; 100 turns it on for everyone and removes the segment', async () => {
    const at = (percent: number) => flagsmith({ percent });
    const root = codebase(READS);
    for (const [from, to, expected] of [
      [5, 25, ['segment 9 to 25%']],
      [25, 0, ['segment 9 to 0%']],
      [50, 100, ['default 50 on in prod-key', 'delete segment 9']],
    ] as const) {
      const { client, writes } = at(from);
      const plan = await planRollout({ flag: 'gift_wrap', environment: 'Production', percent: to }, { client, projectId: 1, scan: scan(root) });
      if ('error' in plan) throw new Error(plan.error);
      expect(plan.current.percent).toBe(from);
      expect(plan.problems).toEqual([]);
      await applyRollout(plan, client, 1);
      expect(writes).toEqual(expected);
    }
  });

  it('refuses a step that changes nothing, and warns about a big jump', async () => {
    const root = codebase(READS);
    const same = await planRollout({ flag: 'gift_wrap', environment: 'Production', percent: 25 }, { client: flagsmith({ percent: 25 }).client, projectId: 1, scan: scan(root) });
    expect('problems' in same && same.problems[0]).toMatch(/already on for 25%/);
    const jump = await planRollout({ flag: 'gift_wrap', environment: 'Production', percent: 90 }, { client: flagsmith({ percent: 5 }).client, projectId: 1, scan: scan(root) });
    expect('notes' in jump && jump.notes.join(' ')).toMatch(/big jump, from 5% to 90%/);
  });
});
