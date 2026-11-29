import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildReport, crossesZero, ownSrm, renderReport, usersNeeded, wiringProblems } from '../src/experiment/report.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const EXPOSED = "export async function page(flagsmith, user) {\n  const f = await flagsmith.getExperimentFlag('cta', user);\n  return f.value;\n}\n";
const UNEXPOSED = "export async function cart(flagsmith, user) {\n  const flags = await flagsmith.getIdentityFlags(user);\n  return flags.getFeatureValue('cta');\n}\n";
function code(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-report-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'src'));
  for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, 'src', f), t);
  return scan(root);
}

function flagsmith(payload: unknown, extra: Record<string, unknown> = {}) {
  const experiment = {
    id: 9, name: 'CTA copy', status: 'running', feature: 5, hypothesis: '"Buy now" gets more clicks than "Checkout".', created_at: '2026-11-20T10:00:00Z', started_at: '2026-11-20T10:05:00Z', ended_at: null,
    experiment_rollout: { enabled: true, rollout_percentage: 100, multivariate_feature_state_values: [{ multivariate_feature_option: 24, percentage_allocation: 50 }] },
  };
  return {
    listEnvironments: async () => [{ id: 2, name: 'Production', api_key: 'prod-key', project: 1 }],
    listFeatures: async () => [{ id: 5, name: 'cta' }],
    listExperiments: async () => [experiment],
    getExperiment: async () => experiment,
    listMultivariateOptions: async () => [{ id: 24, key: 'buy_now', string_value: 'buy_now', integer_value: null, boolean_value: null }],
    getExperimentResults: async () => ({ as_of: '2026-11-27T21:48:00Z', payload }),
    listExperimentMetrics: async () => [{ id: 1, name: 'Clicked buy' }],
    ...extra,
  } as unknown as FlagsmithClient;
}

const WINNING = { srm_p_value: 0.41, metrics: [{ metric_id: 1, variants: { control: { n: 1000, sum: 190 }, buy_now: { n: 1010, sum: 280 } }, inference: { buy_now: { lift: 0.47, chance_to_win: 0.9997, ci_low: 0.2, ci_high: 0.7 } } }] };

describe('the experiment report', () => {
  it('explains a clear winner: hypothesis, split, trust checks, the table and the next step', async () => {
    const report = await buildReport({ flag: 'cta', environment: 'production' }, { client: flagsmith(WINNING), projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in report) throw new Error(report.error);
    const md = renderReport(report);
    expect(md).toContain('**Hypothesis.** "Buy now" gets more clicks than "Checkout".');
    expect(md).toContain('- `control`: 50%');
    expect(md).toContain('- `buy_now` ("buy_now"): 50%');
    expect(md).toContain('✓ Sample ratio: users split as configured (p = 0.410).');
    expect(md).toContain('✓ Every read in the code that shows a variant records an exposure.');
    expect(md).toContain('| `control` | 1000 | 190 | 19.0% | baseline | – | – |');
    expect(md).toContain('| `buy_now` | 1010 | 280 | 27.7% | +47.0% | +20.0% to +70.0% | 100.0% |');
    expect(md).toContain('**`buy_now` wins**: a 100.0% chance to beat control, +47.0% on Clicked buy.');
    expect(md).toContain('flagsweep ship cta --env "Production"');
  });

  it("won't call it when users didn't split as configured, or the code leaves users out", async () => {
    const srm = await buildReport({ flag: 'cta', environment: 'Production' }, { client: flagsmith({ ...WINNING, srm_p_value: 0.00001 }), projectId: 1, scan: code({ 'page.js': EXPOSED, 'cart.js': UNEXPOSED }) });
    if ('error' in srm) throw new Error(srm.error);
    const md = renderReport(srm);
    expect(md).toContain('✗ Sample ratio mismatch');
    expect(md).toMatch(/✗ src[\\/]cart\.js:3 getFeatureValue\(\) show the variant without recording an exposure/);
    expect(md).toContain('**No decision.** Sample ratio mismatch');
  });

  it('says what it would take when there is not enough data', async () => {
    const thin = { srm_p_value: null, metrics: [{ metric_id: 1, variants: { control: { n: 3, sum: 0 }, buy_now: { n: 5, sum: 3 } }, inference: { buy_now: null } }] };
    const report = await buildReport({ flag: 'cta', environment: 'Production' }, { client: flagsmith(thin), projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in report) throw new Error(report.error);
    const md = renderReport(report);
    expect(md).toContain('| `buy_now` | 5 | 3 | 60.0% | – | – | – |');
    expect(md).toContain('**Not decided yet**: not enough data yet for buy_now.');
  });

  it('refreshes first when asked, and says so when Flagsmith refused (once every 5 minutes)', async () => {
    let fresh = false;
    const client = flagsmith(WINNING, {
      refreshExperimentResults: async () => { fresh = true; },
      getExperimentResults: async () => ({ as_of: fresh ? '2026-11-28T09:00:00Z' : '2026-11-27T21:48:00Z', payload: WINNING }),
    });
    const report = await buildReport({ flag: 'cta', environment: 'Production', refresh: { timeoutMs: 1000, pollMs: 5 } }, { client, projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in report) throw new Error(report.error);
    expect(report.asOf).toBe('2026-11-28T09:00:00Z');
    const refused = await buildReport({ flag: 'cta', environment: 'Production', refresh: { timeoutMs: 1000, pollMs: 5 } }, { client: flagsmith(WINNING, { refreshExperimentResults: async () => { throw new Error('POST refresh: 429'); } }), projectId: 1, scan: code({ 'page.js': EXPOSED }) });
    if ('error' in refused) throw new Error(refused.error);
    expect(renderReport(refused)).toContain('Flagsmith recalculated less than 5 minutes ago');
  });

  it('names the problem when there is no experiment', async () => {
    expect(await buildReport({ flag: 'cta', environment: 'Production' }, { client: flagsmith(WINNING, { listExperiments: async () => [] }), projectId: 1, scan: code({}) })).toEqual({ error: 'No experiment on "cta" in Production.' });
  });
});

describe('when the numbers are thin', () => {
  const split = [{ variant: 'control', value: undefined, percent: 50 }, { variant: 'buy_now', value: 'Buy now', percent: 50 }];
  const row = (variant: string, users: number, conversions: number) =>
    ({ variant, users, conversions, rate: users ? conversions / users : null, lift: null, ciLow: null, ciHigh: null, chanceToWin: null });
  const metrics = (a: [number, number], b: [number, number]) => [{ id: 1, name: 'purchase', rows: [row('control', ...a), row('buy_now', ...b)] }];

  it('checks the sample ratio itself when Flagsmith has not, once there are enough users', () => {
    expect(ownSrm({ split, metrics: metrics([3, 0], [5, 3]) })).toBeNull();
    expect(ownSrm({ split, metrics: metrics([500, 50], [500, 60]) })).toBeCloseTo(1, 5);
    // 600 vs 400 on a 50/50 split: chi-square 40, p far below 0.001.
    expect(ownSrm({ split, metrics: metrics([600, 60], [400, 50]) })!).toBeLessThan(1e-6);
  });

  it('estimates the users each variant needs, or says it is too early to', () => {
    expect(usersNeeded({ metrics: metrics([3, 0], [5, 3]) })).toMatch(/^With 8 users so far, there's too little/);
    // 10% vs 13.5%: about 1,400 per variant at 95% confidence and 80% power.
    expect(usersNeeded({ metrics: metrics([200, 20], [200, 27]) })).toMatch(/about 1,[34]\d\d users per variant/);
    expect(usersNeeded({ metrics: metrics([5000, 500], [5000, 675]) })).toBeNull();
  });
});

describe('the wiring mistakes from "How to Win Toggle Wars"', () => {
  const split = [{ variant: 'control', value: undefined, percent: 50 }, { variant: 'buy_now', value: 'Buy now', percent: 50 }];
  const row = (variant: string, users: number, conversions: number, ci: [number, number] | null = null) =>
    ({ variant, users, conversions, rate: users ? conversions / users : null, lift: null, ciLow: ci?.[0] ?? null, ciHigh: ci?.[1] ?? null, chanceToWin: ci ? 0.84 : null });

  it('catches exposures on one side only, and conversions that never fire', () => {
    const one = wiringProblems({ split, metrics: [{ id: 1, name: 'signup', rows: [row('control', 300, 30), row('buy_now', 0, 0)] }] });
    expect(one).toHaveLength(1);
    expect(one[0]).toMatch(/^No users in `buy_now`/);
    const flat = wiringProblems({ split, metrics: [{ id: 1, name: 'signup', rows: [row('control', 150, 0), row('buy_now', 150, 0)] }] });
    expect(flat[0]).toMatch(/300 users counted but no "signup" conversions/);
    expect(wiringProblems({ split, metrics: [{ id: 1, name: 'signup', rows: [row('control', 150, 15), row('buy_now', 150, 20)] }] })).toEqual([]);
  });

  it('says an interval across zero is not a win', () => {
    const metrics = (ci: [number, number]) => [{ id: 1, name: 'signup', rows: [row('control', 400, 40), row('buy_now', 400, 46, ci)] }];
    expect(crossesZero({ metrics: metrics([-0.141, 0.44]) })).toMatch(/from -14\.1% to \+44\.0%, across zero.*isn't a win yet/);
    expect(crossesZero({ metrics: metrics([0.043, 0.494]) })).toBeNull();
  });
});
