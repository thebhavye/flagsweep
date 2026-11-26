import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runDoctor, type Check } from '../src/doctor.js';
import { FlagsmithApiError, type FlagsmithClient } from '../src/flagsmith/client.js';
import { SnapshotBuilder, ref, scanOf } from './helpers.js';

function fake(overrides: Partial<Record<keyof FlagsmithClient, unknown>> = {}) {
  const b = new SnapshotBuilder();
  const busy = b.feature('busy_flag');
  const quiet = b.feature('quiet_flag');
  const evaluated: number[] = [];
  const client = {
    getProject: async () => b.build().project,
    listEnvironments: async () => b.environments,
    listFeatures: async () => [busy, quiet],
    listExperiments: async () => [],
    getEvaluationData: async (_p: number, featureId: number) => {
      evaluated.push(featureId);
      return featureId === busy.id ? [{ day: '2026-11-20', count: 12 }] : [];
    },
    request: async () => ({}),
    ...overrides,
  } as unknown as FlagsmithClient;
  return { client, busy, quiet, evaluated };
}

const find = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;
const base = { apiUrl: 'http://flagsmith.test/api/v1', projectId: 1, hasAuth: true };
// quiet_flag is read in one place, busy_flag in three.
const scanned = scanOf([ref('quiet_flag'), ref('busy_flag'), ref('busy_flag', { line: 2 }), ref('busy_flag', { line: 3 })]);

describe('flagsweep doctor', () => {
  it('says what is missing before trying anything', async () => {
    const { client } = fake();
    const checks = await runDoctor({ ...base, client, hasAuth: false, projectId: undefined, scan: scanned });
    expect(find(checks, 'Credentials').status).toBe('fail');
    expect(find(checks, 'Project').fix).toMatch(/FLAGSMITH_PROJECT_ID/);
  });

  it('explains a refused key', async () => {
    const { client } = fake({ getProject: async () => { throw new FlagsmithApiError('GET', '/projects/1/', 401, 'Invalid token'); } });
    const check = find(await runDoctor({ ...base, client, scan: scanned }), 'Flagsmith');
    expect(check).toMatchObject({ status: 'fail', detail: 'Flagsmith refused the key (401).' });
  });

  it('samples analytics from the most-read flags first, stopping at the first evaluated one', async () => {
    const { client, busy, evaluated } = fake();
    const check = find(await runDoctor({ ...base, client, scan: scanned }), 'Flag analytics');
    expect(check.status).toBe('ok');
    expect(evaluated).toEqual([busy.id]); // one request: busy_flag is read most, and was evaluated
  });

  it('warns when the code names a flag the project does not have, or the OpenFeature provider is unknown', async () => {
    const { client } = fake();
    const scan = scanOf([ref('busy_flag'), ref('typo_flag', { method: 'getStringValue', read: 'value_or_default', runtime: 'js' })]);
    const checks = await runDoctor({ ...base, client, scan });
    expect(find(checks, 'Flags in code').detail).toMatch(/typo_flag/);
    expect(find(checks, 'OpenFeature')).toMatchObject({ status: 'warn' });
  });

  it('has Flagsmith send a real signed test webhook to a temporary listener', async () => {
    const port = 18_790 + Math.floor(Math.random() * 500);
    // Stand-in for Flagsmith's POST /webhooks/test/: send a signed sample to the URL.
    const { client } = fake({
      request: async (_method: string, _path: string, body: { webhook_url: string; secret: string }) => {
        const payload = JSON.stringify({ event_type: 'FLAG_UPDATED', data: {} });
        const signature = createHmac('sha256', body.secret).update(payload).digest('hex');
        await fetch(body.webhook_url, { method: 'POST', body: payload, headers: { 'X-Flagsmith-Signature': signature } });
        return { detail: 'Webhook test successful' };
      },
    });
    const check = find(await runDoctor({ ...base, client, scan: scanned, webhookUrl: `http://127.0.0.1:${port}/` }), 'Guard webhooks');
    expect(check.status).toBe('ok');
  });

  it("explains Flagsmith's private-address protection, with the fix", async () => {
    const { client } = fake({
      request: async () => { throw new FlagsmithApiError('POST', '/webhooks/test/', 400, '{"webhook_url":["URLs must not target internal or private network addresses."]}'); },
    });
    const check = find(await runDoctor({ ...base, client, scan: scanned, webhookUrl: 'http://127.0.0.1:18789/' }), 'Guard webhooks');
    expect(check.status).toBe('fail');
    expect(check.detail).toMatch(/blocks webhooks to private addresses/);
    expect(check.fix).toMatch(/SSRF_ALLOWED_HOSTS=127\.0\.0\.1/);
    expect(check.fix).toMatch(/host\.docker\.internal:18789/);
  });
});
