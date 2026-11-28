import { describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { decideWinner } from '../src/analyze/experiment.js';
import { NOW, SnapshotBuilder, daysAgo, option, ref, results, scanOf } from './helpers.js';

const flagOf = (audit: ReturnType<typeof classify>, name: string) => {
  const found = audit.flags.find((f) => f.flag === name);
  if (!found) throw new Error(`no report for ${name}`);
  return found;
};

describe('stale detection', () => {
  it('marks a flag stale when every environment serves the same thing and it is idle', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('new_checkout');
    b.everywhere(f, { enabled: true, updated_at: daysAgo(90) });
    const report = flagOf(classify(scanOf([ref('new_checkout')]), b.build(), { now: NOW }), 'new_checkout');
    expect(report.status).toBe('stale');
    expect(report.resolved).toEqual({ enabled: true, value: null });
    expect(report.idleDays).toBe(90);
    expect(report.blockers).toEqual([]);
  });

  it('is not stale while changed within the project stale window', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('new_checkout');
    b.state(f, 1, { updated_at: daysAgo(90) }).state(f, 2, { updated_at: daysAgo(10) });
    const report = flagOf(classify(scanOf([ref('new_checkout')]), b.build()), 'new_checkout');
    expect(report.status).toBe('live');
    expect(report.reasons[0]).toMatch(/changed 10 days ago; stale after 30 days/);
  });

  it("uses the project's stale_flags_limit_days", () => {
    const b = new SnapshotBuilder();
    b.staleDays = 7;
    const f = b.feature('x');
    b.everywhere(f, { updated_at: daysAgo(10) });
    expect(flagOf(classify(scanOf([ref('x')]), b.build()), 'x').status).toBe('stale');
  });

  it('is not stale when environments disagree', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('x');
    b.state(f, 1, { enabled: true }).state(f, 2, { enabled: false });
    const report = flagOf(classify(scanOf([ref('x')]), b.build()), 'x');
    expect(report.status).toBe('live');
    expect(report.reasons[0]).toMatch(/Development → enabled; Production → disabled/);
  });

  it('can ignore an environment such as a sandbox', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('x');
    b.state(f, 1, { enabled: true }).state(f, 2, { enabled: false });
    const report = flagOf(classify(scanOf([ref('x')]), b.build(), { ignoreEnvironments: ['development'] }), 'x');
    expect(report.status).toBe('stale');
    expect(report.resolved?.enabled).toBe(false);
  });

  it('is not stale with a segment override, even one the feature-state list missed', () => {
    const b = new SnapshotBuilder();
    const listed = b.feature('listed');
    b.everywhere(listed).segmentOverride(listed, 2);
    const counted = b.feature('counted');
    b.everywhere(counted).reportedCounts(counted, 2, { segment: 1 });
    const audit = classify(scanOf([ref('listed'), ref('counted')]), b.build());
    expect(flagOf(audit, 'listed').status).toBe('live');
    expect(flagOf(audit, 'listed').reasons).toContain('1 segment override in Production.');
    expect(flagOf(audit, 'counted').status).toBe('live');
  });

  it('is not stale with identity overrides', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('x');
    b.everywhere(f).reportedCounts(f, 2, { identity: 3 });
    const report = flagOf(classify(scanOf([ref('x')]), b.build()), 'x');
    expect(report.status).toBe('live');
    expect(report.reasons).toContain('3 identity overrides in Production.');
  });

  it('a recent segment-override edit keeps the flag fresh', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('x');
    b.everywhere(f, { updated_at: daysAgo(100) });
    b.reportedCounts(f, 2, { segment: 0 });
    b.states.get(2)!.push({ ...b.states.get(2)![0]!, id: 9, feature_segment: 5, updated_at: daysAgo(3) });
    expect(flagOf(classify(scanOf([ref('x')]), b.build()), 'x').idleDays).toBe(3);
  });

  it('only compares the parts of the flag the code reads', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('x');
    b.state(f, 1, { value: 'blue' }).state(f, 2, { value: 'green' });
    // Code only asks whether it's enabled, so different values don't matter...
    expect(flagOf(classify(scanOf([ref('x', { read: 'enabled' })]), b.build()), 'x').status).toBe('stale');
    // ...but they do as soon as it reads the value.
    expect(flagOf(classify(scanOf([ref('x', { read: 'value', method: 'getValue' })]), b.build()), 'x').status).toBe('live');
  });

  it('resolves the value for value reads', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('limit');
    b.everywhere(f, { value: { type: 'int', integer_value: 25, string_value: null, boolean_value: null } });
    const report = flagOf(classify(scanOf([ref('limit', { read: 'value' })]), b.build()), 'limit');
    expect(report.resolved).toEqual({ enabled: true, value: 25 });
  });

  it('respects permanent tags', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('kill_switch', { tags: [7] });
    b.everywhere(f);
    expect(flagOf(classify(scanOf([ref('kill_switch')]), b.build()), 'kill_switch').status).toBe('permanent');
  });

  it('blocks cleanup where a read could be one of several flags', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('beta_a');
    b.everywhere(f);
    const report = flagOf(classify(scanOf([ref('beta_a', { resolution: 'union', line: 12 })]), b.build()), 'beta_a');
    expect(report.status).toBe('stale');
    expect(report.blockers[0]).toMatch(/src\/app.ts:12/);
  });
});

describe('flags missing from one side', () => {
  it('reports code reading a flag that does not exist, with a typo hint', () => {
    const b = new SnapshotBuilder();
    b.everywhere(b.feature('new_checkout'));
    const audit = classify(scanOf([ref('new_chekout')]), b.build());
    const report = flagOf(audit, 'new_chekout');
    expect(report.status).toBe('missing');
    expect(report.severity).toBe('error');
    expect(report.reasons).toContain('Did you mean "new_checkout"?');
    expect(audit.flags[0]!.flag).toBe('new_chekout'); // errors sort first
  });

  it('reports code reading an archived flag', () => {
    const b = new SnapshotBuilder();
    b.feature('old', { is_archived: true });
    expect(flagOf(classify(scanOf([ref('old')]), b.build()), 'old').status).toBe('archived');
  });

  it('reports flags nothing reads as unused', () => {
    const b = new SnapshotBuilder();
    b.everywhere(b.feature('orphan'));
    expect(flagOf(classify(scanOf([]), b.build()), 'orphan').status).toBe('unused');
  });

  it('downgrades unused to unverified when the code reads flags by runtime name', () => {
    const b = new SnapshotBuilder();
    b.everywhere(b.feature('orphan'));
    const dynamic = [{ file: 'a.ts', line: 1, column: 1, language: 'typescript' as const, method: 'hasFeature', expression: 'name', snippet: '' }];
    const audit = classify(scanOf([], dynamic), b.build());
    expect(flagOf(audit, 'orphan').status).toBe('unverified');
    expect(audit.warnings.join(' ')).toMatch(/runtime/);
  });
});

describe('experiments', () => {
  const setup = (status: 'running' | 'completed', chances: Record<string, number | null>, srm = 0.5) => {
    const b = new SnapshotBuilder();
    const f = b.feature('checkout_button', { type: 'MULTIVARIATE', multivariate_options: [option('buy_now', 'Buy now')] });
    b.everywhere(f, { value: 'Checkout', multivariate_feature_state_values: [{ multivariate_feature_option: 1, percentage_allocation: 50 }] });
    b.experiment(f, status, results(chances, srm));
    return flagOf(classify(scanOf([ref('checkout_button', { read: 'flag', method: 'useExperiment' })]), b.build()), 'checkout_button');
  };

  it('ships the winning treatment once the experiment completed', () => {
    const report = setup('completed', { buy_now: 0.97 });
    expect(report.status).toBe('concluded');
    expect(report.resolved).toEqual({ enabled: true, value: 'Buy now', variant: 'buy_now' });
    expect(report.blockers).toEqual([]);
  });

  it('ships control when every treatment clearly lost', () => {
    const report = setup('completed', { buy_now: 0.02 });
    expect(report.status).toBe('concluded');
    expect(report.resolved).toEqual({ enabled: true, value: 'Checkout', variant: 'control' });
  });

  it('a running experiment with a winner must be completed first', () => {
    const report = setup('running', { buy_now: 0.99 });
    expect(report.status).toBe('concluded');
    expect(report.blockers[0]).toMatch(/Complete experiment/);
  });

  it('a running experiment without a winner keeps the flag', () => {
    expect(setup('running', { buy_now: 0.7 }).status).toBe('experimenting');
  });

  it('a completed experiment without a winner leaves the decision to a person', () => {
    const report = setup('completed', { buy_now: 0.7 });
    expect(report.status).toBe('live');
    expect(report.reasons[0]).toMatch(/without a clear winner/);
  });

  it('reports a completed experiment whose rollout Flagsmith left live, still splitting users', () => {
    // Seen on Flagsmith 2.294.0: completed with "control", 47% of visitors still got the variant.
    const b = new SnapshotBuilder();
    const f = b.feature('checkout_button', { type: 'MULTIVARIATE', multivariate_options: [option('buy_now', 'Buy now')] });
    b.everywhere(f, { value: 'Checkout' });
    b.experiment(f, 'completed', results({ buy_now: 0.5 }));
    const experiment = b.experiments[0]!;
    experiment.experiment_rollout = { enabled: true, rollout_percentage: 100, multivariate_feature_state_values: [{ multivariate_feature_option: f.multivariate_options[0]!.id, percentage_allocation: 50 }] };
    const report = flagOf(classify(scanOf([ref('checkout_button', { read: 'flag', method: 'useExperiment' })]), b.build()), 'checkout_button');
    expect(report.severity).toBe('error');
    expect(report.reasons[0]).toBe(`Experiment "checkout_button test" is completed, but its rollout is still live in Production: Flagsmith still serves "Buy now" to 50% of users there, whatever the decision was. Remove the "experiment-${experiment.id}-rollout" segment override in the dashboard, or start the next experiment on the flag (which removes it).`);
    expect(report.blockers.at(-1)).toMatch(/still serving its variant/);

    // Once Flagsmith removes it, the experiment reads as finished again.
    experiment.experiment_rollout = null;
    expect(flagOf(classify(scanOf([ref('checkout_button', { read: 'flag', method: 'useExperiment' })]), b.build()), 'checkout_button').severity).not.toBe('error');
  });

  it('refuses results with a sample ratio mismatch', () => {
    expect(setup('completed', { buy_now: 0.99 }, 0.0001).status).toBe('live');
  });
});

describe('decideWinner', () => {
  it('needs a single treatment above the threshold', () => {
    expect(decideWinner(results({ a: 0.96, b: 0.5 }))).toMatchObject({ kind: 'winner', variant: 'a' });
    expect(decideWinner(results({ a: 0.96, b: 0.97 }))).toMatchObject({ kind: 'inconclusive' });
  });

  it('only crowns control when every treatment has data', () => {
    expect(decideWinner(results({ a: 0.01, b: null }))).toMatchObject({ kind: 'inconclusive', reason: expect.stringMatching(/not enough data yet for b/) });
    expect(decideWinner(results({ a: 0.01, b: 0.03 }))).toMatchObject({ kind: 'winner', variant: 'control' });
  });

  it('honours a custom threshold', () => {
    expect(decideWinner(results({ a: 0.92 }), { threshold: 0.9 })).toMatchObject({ kind: 'winner' });
    expect(decideWinner(results({ a: 0.92 }))).toMatchObject({ kind: 'inconclusive' });
  });

  it('handles missing results', () => {
    expect(decideWinner(null)).toMatchObject({ kind: 'inconclusive', reason: 'no results computed yet' });
  });

  it('ignores SRM when the server could not compute it', () => {
    expect(decideWinner(results({ a: 0.99 }, null))).toMatchObject({ kind: 'winner' });
  });
});
