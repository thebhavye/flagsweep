import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { fetchUsage, type UsageData } from '../src/analyze/usage.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { SnapshotBuilder, ref, scanOf } from './helpers.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** environment id → feature id → evaluations */
function usage(entries: [number, number, number][], reporting?: number[]): UsageData {
  const counts = new Map<number, Map<number, number>>();
  for (const [env, feature, count] of entries) {
    const byFeature = counts.get(env) ?? new Map<number, number>();
    byFeature.set(feature, count);
    counts.set(env, byFeature);
  }
  const active = reporting ?? [...counts].filter(([, m]) => [...m.values()].some((c) => c > 0)).map(([id]) => id);
  return { periodDays: 30, counts, reporting: new Set(active) };
}

describe('fetching evaluation counts', () => {
  it('sums the daily counts, knows which environments report, and caches for an hour', async () => {
    const calls: string[] = [];
    const client = {
      getEvaluationData: async (_p: number, featureId: number, environmentId: number) => {
        calls.push(`${environmentId}/${featureId}`);
        return featureId === 1 ? [{ day: '2026-11-20', count: 30 }, { day: '2026-11-21', count: 12 }] : [];
      },
    } as unknown as FlagsmithClient;
    const b = new SnapshotBuilder();
    const used = b.feature('used', { id: 1 } as never);
    const idle = b.feature('idle', { id: 2 } as never);
    const pairs = [{ feature: used, environment: b.environments[1]! }, { feature: idle, environment: b.environments[1]! }, { feature: idle, environment: b.environments[0]! }];
    const dir = mkdtempSync(path.join(tmpdir(), 'flagsweep-usage-'));
    dirs.push(dir);
    const cacheFile = path.join(dir, 'cache.json');

    const first = await fetchUsage(client, 1, { pairs, cacheFile, spacingMs: 0, now: 1_000 });
    expect(first.counts.get(2)!.get(1)).toBe(42);
    expect(first.counts.get(2)!.get(2)).toBe(0);
    expect([...first.reporting]).toEqual([2]); // Development had no evaluations at all
    expect(calls).toHaveLength(3);

    await fetchUsage(client, 1, { pairs, cacheFile, spacingMs: 0, now: 1_000 + 30 * 60_000 });
    expect(calls).toHaveLength(3); // within the hour: from the cache
    await fetchUsage(client, 1, { pairs, cacheFile, spacingMs: 0, now: 1_000 + 61 * 60_000 });
    expect(calls).toHaveLength(6);
  });
});

describe('runtime evidence in the audit', () => {
  const setup = () => {
    const b = new SnapshotBuilder();
    const other = b.feature('other_service_flag');
    const dead = b.feature('dead_flag');
    const read = b.feature('read_flag');
    const busy = b.feature('busy_flag');
    for (const f of [other, dead, read, busy]) b.everywhere(f, { updated_at: '2026-01-01T00:00:00Z' });
    return { b, other, dead, read, busy };
  };

  it("keeps a flag another service evaluates from looking unused, so it's never archived", () => {
    const { b, other } = setup();
    const audit = classify(scanOf([]), b.build(), { usage: usage([[2, other.id, 1_234]]) });
    const report = audit.flags.find((f) => f.flag === 'other_service_flag')!;
    expect(report.status).toBe('live');
    expect(report.reasons[0]).toBe("Not read in this repository, but evaluated 1,234 times in the last 30 days (Production: 1,234): another service or repository reads it. Don't archive it.");
  });

  it('confirms unused with zero evaluations where other flags are evaluated, and upgrades unverified', () => {
    const { b, dead, busy } = setup();
    const data = usage([[2, dead.id, 0], [2, busy.id, 500]]);
    const plain = classify(scanOf([ref('busy_flag')]), b.build(), { usage: data }).flags.find((f) => f.flag === 'dead_flag')!;
    expect(plain.status).toBe('unused');
    expect(plain.reasons.at(-1)).toMatch(/Evaluated 0 times in the last 30 days in Production, where other flags are evaluated/);

    const withDynamic = scanOf([ref('busy_flag')], [{ file: 'a.ts', line: 1, column: 1, language: 'typescript', method: 'hasFeature', expression: 'name', snippet: '' }]);
    const upgraded = classify(withDynamic, b.build(), { usage: data }).flags.find((f) => f.flag === 'dead_flag')!;
    expect(upgraded.status).toBe('unused'); // was "unverified" because of the runtime-named read
    expect(upgraded.reasons[0]).toMatch(/so the reads with runtime names don't use it either/);
  });

  it('claims only for environments that report analytics, and names the ones it cannot vouch for', () => {
    const { b, dead, busy } = setup();
    // Production reports (busy_flag was evaluated); Development reports nothing.
    const data = usage([[2, dead.id, 0], [2, busy.id, 70], [1, dead.id, 0]]);
    const report = classify(scanOf([ref('busy_flag')]), b.build(), { usage: data }).flags.find((f) => f.flag === 'dead_flag')!;
    expect(report.status).toBe('unused');
    expect(report.reasons.at(-1)).toBe("Evaluated 0 times in the last 30 days in Production, where other flags are evaluated (Development reports no analytics, so it isn't covered).");
    // An "unverified" flag needs every environment to vouch for it before it's called unused.
    const withDynamic = scanOf([ref('busy_flag')], [{ file: 'a.ts', line: 1, column: 1, language: 'typescript', method: 'hasFeature', expression: 'name', snippet: '' }]);
    expect(classify(withDynamic, b.build(), { usage: data }).flags.find((f) => f.flag === 'dead_flag')!.status).toBe('unverified');
  });

  it("doesn't treat a zero as evidence where nothing reports analytics", () => {
    const { b, dead } = setup();
    const audit = classify(scanOf([]), b.build(), { usage: usage([[2, dead.id, 0]]) });
    expect(audit.flags.find((f) => f.flag === 'dead_flag')!.reasons.join(' ')).not.toMatch(/Evaluated 0 times/);
    expect(audit.warnings.join(' ')).toMatch(/No flag evaluations were recorded/);
  });

  it('notes code that reads a flag nothing evaluates in production', () => {
    const { b, read, busy } = setup();
    const audit = classify(scanOf([ref('read_flag'), ref('busy_flag')]), b.build(), { usage: usage([[2, read.id, 0], [2, busy.id, 90]]) });
    expect(audit.flags.find((f) => f.flag === 'read_flag')!.reasons.at(-1)).toBe('Read in code, but evaluated 0 times in Production in the last 30 days: the code that reads it may never run there.');
  });

  it('says how much traffic goes through reads that mismatch', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.everywhere(f, { value: '12.5' });
    const read = ref('discount_percent', { language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', runtime: 'python', fallback: 0 });
    const report = classify(scanOf([read]), b.build(), { usage: usage([[2, f.id, 4_213]]) }).flags[0]!;
    expect(report.reasons[0]).toBe('4,213 evaluations in Production in the last 30 days go through these reads.');
    expect(report.usage).toEqual([{ environment: 'Production', count: 4_213 }]);
  });
});
