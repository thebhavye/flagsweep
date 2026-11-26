import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyShip, planShip } from '../src/experiment/ship.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const EXPOSED = "export async function page(flagsmith, user) {\n  const f = await flagsmith.getExperimentFlag('cta', user);\n  return f.value;\n}\n";
const UNEXPOSED = "export async function cart(flagsmith, user) {\n  const flags = await flagsmith.getIdentityFlags(user);\n  return flags.getFeatureValue('cta');\n}\n";
function code(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-ship-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'src'));
  for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, 'src', f), t);
  return scan(root);
}

/** A stand-in Flagsmith with experiment 9 on "cta", recording writes; `served` is what verification evaluations return. */
function flagsmith(chance: number, served = 'buy_now') {
  const writes: string[] = [];
  const client = {
    listEnvironments: async () => [{ id: 2, name: 'Production', api_key: 'prod-key', project: 1 }],
    listFeatures: async () => [{ id: 5, name: 'cta' }],
    listExperiments: async () => [{ id: 9, name: 'CTA copy', status: 'running', feature: 5 }],
    getExperimentResults: async () => ({ payload: { srm_p_value: 0.4, metrics: [{ metric_id: 1, variants: { control: { n: 1000, sum: 190 }, buy_now: { n: 1000, sum: 280 } }, inference: { buy_now: { lift: 0.47, chance_to_win: chance, ci_low: 0.2, ci_high: 0.7 } } }] } }),
    listMultivariateOptions: async () => [{ id: 24, key: 'buy_now', string_value: 'buy_now', integer_value: null, boolean_value: null }],
    listAllFeatureStates: async () => [{ id: 50, feature: 5, enabled: true, feature_state_value: 'checkout', identity: null, feature_segment: null }],
    setExperimentRollout: async (_k: string, id: number, body: { multivariate_feature_state_values: unknown[] }) => { writes.push(`rollout ${id} ${JSON.stringify(body.multivariate_feature_state_values)}`); },
    setVariantWeights: async (key: string, feature: number, weights: unknown) => { writes.push(`default weights ${feature} in ${key} ${JSON.stringify(weights)}`); },
    completeExperiment: async (_k: string, id: number, decision: unknown) => { writes.push(`complete ${id} ${JSON.stringify(decision)}`); },
    identityFlags: async () => [{ feature: { id: 5, name: 'cta' }, enabled: true, feature_state_value: served }],
  } as unknown as FlagsmithClient;
  return { client, writes };
}

describe("shipping an experiment's winner", () => {
  it('ships a clear winner to the experiment and the default before completing, then checks real evaluations', async () => {
    const { client, writes } = flagsmith(0.9997);
    const plan = await planShip({ flag: 'cta', environment: 'Production' }, { client, projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.problems).toEqual([]);
    expect(plan.evidence).toContain('"buy_now" wins with a 99.97% chance to beat control (+47.0%).');
    const check = await applyShip(plan, client, 5);
    expect(writes).toEqual([
      'rollout 9 [{"multivariate_feature_option":24,"percentage_allocation":100}]',
      'default weights 5 in prod-key [{"id":24,"weight":100}]',
      'complete 9 {"rollout_decision":"variant","rollout_variant":24}',
    ]);
    expect(check).toEqual({ got: 5, of: 5, values: { buy_now: 5 } });
  });

  it('reports when users still get something else after shipping', async () => {
    const { client } = flagsmith(0.99, 'checkout');
    const plan = await planShip({ flag: 'cta', environment: 'Production' }, { client, projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in plan) throw new Error(plan.error);
    expect(await applyShip(plan, client, 3)).toEqual({ got: 0, of: 3, values: { checkout: 3 } });
  });

  it('refuses without a clear winner, and when the code leaves users out of the results', async () => {
    const unclear = await planShip({ flag: 'cta', environment: 'Production' }, { client: flagsmith(0.7).client, projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    expect('problems' in unclear && unclear.problems[0]).toMatch(/^No winner yet/);
    const biased = await planShip({ flag: 'cta', environment: 'Production' }, { client: flagsmith(0.99).client, projectId: 1, scan: code({ 'cart.js': UNEXPOSED }) });
    expect('problems' in biased && biased.problems[0]).toMatch(/cart\.js:3 shows the variant with getFeatureValue\(\), which records no exposure/);
  });
});
