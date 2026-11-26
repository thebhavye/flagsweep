import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import type { Feature, FeatureState, Tag } from '../src/flagsmith/types.js';
import { evaluateChange, explain, parseEvent, verifySignature, type FlagUpdatedEvent, type WebhookState } from '../src/guard/evaluate.js';
import { MISMATCH_TAG, startGuard } from '../src/guard/server.js';
import { SnapshotBuilder, ref } from './helpers.js';

/** A real FLAG_UPDATED webhook from self-hosted Flagsmith, with its signature. */
const captured = JSON.parse(readFileSync('test/fixtures/flagsmith/webhook-flag-updated.json', 'utf8')) as { secret: string; signature: string; body: string };

describe('webhooks from Flagsmith', () => {
  it("verifies the X-Flagsmith-Signature of a real webhook, and rejects tampering", () => {
    const body = Buffer.from(captured.body, 'utf8');
    expect(verifySignature(body, captured.signature, captured.secret)).toBe(true);
    expect(verifySignature(body, captured.signature, 'wrong-secret')).toBe(false);
    expect(verifySignature(Buffer.from(captured.body.replace('Standard', 'Express')), captured.signature, captured.secret)).toBe(false);
    expect(verifySignature(body, undefined, captured.secret)).toBe(false);
  });

  it('parses flag changes and ignores other events', () => {
    const event = parseEvent(JSON.parse(captured.body))!;
    expect(event.data.new_state!.feature.name).toBe('shipping_tier');
    expect(event.data.previous_state!.feature_state_value).toBe('standard');
    expect(parseEvent({ event_type: 'AUDIT_LOG_CREATED', data: {} })).toBeUndefined();
    expect(parseEvent({ event_type: 'FLAG_UPDATED', data: { new_state: null } })).toBeUndefined();
  });
});

function state(name: string, featureId: number, environment: { id: number; name: string }, enabled: boolean, value: WebhookState['feature_state_value'], extra: Partial<WebhookState> = {}): WebhookState {
  return { feature: { id: featureId, name }, environment, identity: null, identity_identifier: null, feature_segment: null, enabled, feature_state_value: value, ...extra };
}

function change(next: WebhookState, previous: WebhookState | null): FlagUpdatedEvent {
  return { event_type: 'FLAG_UPDATED', data: { changed_by: 'jane@shop.test', new_state: next, previous_state: previous } };
}

const PRODUCTION = { id: 2, name: 'Production' };
const integerRead = ref('discount_percent', { file: 'pricing.py', line: 14, language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', fallback: 0 });

describe('what a dashboard change does to the code', () => {
  it('reports the mismatch a change creates, and that it can be reverted', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.state(f, 1, { value: 10 }).state(f, 2, { value: '12.5' }); // Flagsmith already has the new value
    const verdict = evaluateChange(
      change(state('discount_percent', f.id, PRODUCTION, true, '12.5'), state('discount_percent', f.id, PRODUCTION, true, 10)),
      [integerRead], f, b.environments, b.states, { complete: true },
    );
    expect(verdict.introduced).toHaveLength(1);
    expect(verdict.introduced[0]!.message).toMatch(/In Production, every call returns the default 0/);
    expect(verdict.revertible).toBe(true);
    expect(verdict.introduced[0]!.hint).toMatch(/isn't a whole number, so Flagsmith stored it as a string/);
    expect(explain(verdict)).toBe([
      'discount_percent changed in Production by jane@shop.test (environment default): on 10 → on "12.5"',
      '  ✗ pricing.py:14  ' + verdict.introduced[0]!.message,
      ...(verdict.introduced[0]!.hint ? [`    ${verdict.introduced[0]!.hint}`] : []),
    ].join('\n'));
  });

  it('reports the change back as a fix', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.everywhere(f, { value: 10 });
    const verdict = evaluateChange(
      change(state('discount_percent', f.id, PRODUCTION, true, 10), state('discount_percent', f.id, PRODUCTION, true, '12.5')),
      [integerRead], f, b.environments, b.states, { complete: true },
    );
    expect(verdict.introduced).toEqual([]);
    expect(verdict.fixed).toHaveLength(1);
    expect(verdict.current).toEqual([]);
  });

  it("doesn't blame a change for a mismatch that was already there", () => {
    // The code compares with "Express"; Flagsmith never served it, before or after.
    const event = parseEvent(JSON.parse(captured.body))!;
    const b = new SnapshotBuilder();
    const f = b.feature('shipping_tier', { id: event.data.new_state!.feature.id } as Partial<Feature>);
    b.state(f, 1, { value: 'express' }).state(f, 2, { value: 'Standard' });
    const read = ref('shipping_tier', { read: 'value_or_default', expects: 'string', fallback: 'standard', compared: [{ value: 'Express', semantics: 'python', line: 23 }] });
    const verdict = evaluateChange(event, [read], f, b.environments, b.states, { complete: true });
    expect(verdict.introduced).toEqual([]);
    expect(verdict.current).toHaveLength(1); // still tagged
  });

  it('treats a new override as new: it has no previous state and is not revertible', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.everywhere(f, { value: 10 });
    b.state(f, 2, { identity: 55, value: 'ten' });
    const verdict = evaluateChange(
      change(state('discount_percent', f.id, PRODUCTION, true, 'ten', { identity: 55, identity_identifier: 'vip@shop.test' }), null),
      [integerRead], f, b.environments, b.states, { complete: true },
    );
    expect(verdict.scope).toBe('identity override (vip@shop.test)');
    expect(verdict.introduced).toHaveLength(1);
    expect(verdict.revertible).toBe(false);
  });

  it('ignores flags the code does not read', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('holiday_banner');
    b.everywhere(f, {});
    const verdict = evaluateChange(change(state('holiday_banner', f.id, PRODUCTION, true, 'x'), null), [], f, b.environments, b.states, { complete: true });
    expect(verdict.unread).toBe(true);
  });
});

describe('the guard server', () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  /** A stand-in for Flagsmith that records what the guard does to it. */
  function fakeFlagsmith(value: FeatureState['feature_state_value']) {
    const b = new SnapshotBuilder();
    const feature = b.feature('discount_percent');
    b.everywhere(feature, { value });
    const calls: string[] = [];
    const tags: Tag[] = [];
    const client = {
      getProject: async () => ({ id: 1, uuid: 'p', name: 'Shop', organisation: 1, stale_flags_limit_days: 30 }),
      listEnvironments: async () => b.environments,
      listFeatures: async () => [feature],
      listAllFeatureStates: async (environmentId: number) => b.states.get(environmentId) ?? [],
      listTags: async () => tags,
      createTag: async (_p: number, tag: { label: string }) => {
        calls.push(`create tag ${tag.label}`);
        const made = { id: 99, label: tag.label } as Tag;
        tags.push(made);
        return made;
      },
      updateFeature: async (_p: number, _id: number, patch: { tags?: number[] }) => {
        calls.push(`tags ${JSON.stringify(patch.tags)}`);
        feature.tags = patch.tags ?? feature.tags;
        return feature;
      },
      updateFeatureState: async (key: string, _id: number, patch: unknown) => {
        calls.push(`revert ${key} ${JSON.stringify(patch)}`);
        return {};
      },
    } as unknown as FlagsmithClient;
    return { client, calls, feature };
  }

  function repo(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-guard-'));
    dirs.push(root);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'pricing.py'), 'from openfeature import api\n\n\ndef quote(c):\n    return api.get_client().get_integer_value("discount_percent", 0, c)\n');
    return root;
  }

  it('refuses unsigned webhooks, then flags, tags and reverts a breaking change', async () => {
    const { client, calls, feature } = fakeFlagsmith('12.5');
    const secret = 'test-secret';
    const guard = await startGuard({ roots: [repo()], client, projectId: 1, port: 0, secret, revert: true, log: () => {} });
    try {
      const body = JSON.stringify(change(state('discount_percent', feature.id, PRODUCTION, true, '12.5'), state('discount_percent', feature.id, PRODUCTION, true, 10)));
      const post = (signature?: string) => fetch(guard.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(signature ? { 'X-Flagsmith-Signature': signature } : {}) } });

      expect((await post()).status).toBe(401);
      expect((await post(createHmac('sha256', secret).update(body).digest('hex'))).status).toBe(202);
      await guard.idle();

      expect(guard.events[0]!.action).toBe('reverted');
      expect(calls).toEqual([
        `create tag ${MISMATCH_TAG.label}`,
        'tags [99]',
        'revert prod {"enabled":true,"feature_state_value":10}',
      ]);
      const events = await (await fetch(`${guard.url}/events`)).json() as { action: string }[];
      expect(events[0]!.action).toBe('reverted');
    } finally {
      await guard.close();
    }
  });

  it('serves its live page, status and a stream of decisions to this machine', async () => {
    const { client, feature } = fakeFlagsmith('12.5');
    const guard = await startGuard({ roots: [repo()], client, projectId: 1, port: 0, revert: true, log: () => {} });
    try {
      const page = await fetch(guard.url);
      expect(page.headers.get('content-type')).toMatch(/text\/html/);
      expect(await page.text()).toContain('<title>Flagsweep guard</title>');
      expect(await (await fetch(`${guard.url}/status`)).json()).toMatchObject({ reads: 1, revert: true, verified: false, describe: false });

      // Open the stream, send a change, and read the decision off the stream.
      const controller = new AbortController();
      const stream = await fetch(`${guard.url}/stream`, { signal: controller.signal });
      const reader = stream.body!.getReader();
      const body = JSON.stringify(change(state('discount_percent', feature.id, PRODUCTION, true, '12.5'), state('discount_percent', feature.id, PRODUCTION, true, 10)));
      await fetch(guard.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
      let text = '';
      while (!text.includes('data: ')) text += new TextDecoder().decode((await reader.read()).value);
      while (!text.includes('\n\n', text.indexOf('data: '))) text += new TextDecoder().decode((await reader.read()).value);
      const decision = JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n', text.indexOf('data: ')))) as { action: string; verdict: { flag: string } };
      expect(decision).toMatchObject({ action: 'reverted', verdict: { flag: 'discount_percent' } });
      controller.abort();
    } finally {
      await guard.close();
    }
  });

  it('refuses the page to other machines', async () => {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) return; // no network address to test from here
    const { client } = fakeFlagsmith(10);
    const guard = await startGuard({ roots: [repo()], client, projectId: 1, port: 0, log: () => {} });
    try {
      const port = new URL(guard.url).port;
      expect((await fetch(`http://${lan.address}:${port}/events`)).status).toBe(403);
      expect((await fetch(`http://${lan.address}:${port}/health`)).status).toBe(200);
    } finally {
      await guard.close();
    }
  });
});
