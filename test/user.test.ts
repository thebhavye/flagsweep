import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { scan } from '../src/scan/index.js';
import { explainUser, renderUser } from '../src/user/explain.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PRICING = 'from openfeature import api\n\n\ndef quote(total, context):\n    discount = api.get_client().get_integer_value("discount_percent", 0, context)\n    return total * (1 - discount / 100)\n';
const CHECKOUT = "import flagsmith from '@flagsmith/flagsmith';\n\nexport function label() {\n  return flagsmith.hasFeature('new_checkout') ? 'new' : 'old';\n}\n";

function codebase(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-user-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'pricing.py'), PRICING);
  writeFileSync(path.join(root, 'src', 'checkout.ts'), CHECKOUT);
  return root;
}

const state = (id: number, feature: number, value: unknown, extra: Record<string, unknown> = {}) => ({
  id, feature, enabled: true, feature_state_value: value, identity: null, feature_segment: null, multivariate_feature_state_values: [], ...extra,
});

/** A stand-in Flagsmith where `beta` users (segment 7) get the discount as the text "12.5". */
function flagsmith(userFlags: { name: string; id: number; value: unknown; enabled?: boolean }[], identityOverrideFor?: number) {
  return {
    listEnvironments: async () => [{ id: 2, name: 'Production', api_key: 'prod-key', project: 1 }],
    identityFlags: async () => userFlags.map((f) => ({ feature: { id: f.id, name: f.name }, enabled: f.enabled ?? true, feature_state_value: f.value })),
    listFeatures: async () => [
      { id: 1, name: 'discount_percent', multivariate_options: [] },
      { id: 2, name: 'new_checkout', multivariate_options: [] },
      { id: 3, name: 'unused_flag', multivariate_options: [] },
    ],
    listAllFeatureStates: async () => [
      state(10, 1, 10),
      state(11, 1, '12.5', { feature_segment: 70 }),
      state(20, 2, null),
      ...(identityOverrideFor ? [state(21, 2, null, { identity: identityOverrideFor, enabled: false })] : []),
    ],
    listExperiments: async () => [],
    findIdentities: async () => (identityOverrideFor ? [{ id: identityOverrideFor, identifier: 'jane' }] : []),
    getFeatureSegment: async () => ({ id: 70, segment: 7, priority: 0 }),
    listSegments: async () => [{ id: 7, name: 'beta' }],
  } as unknown as FlagsmithClient;
}

describe('explaining what one user gets', () => {
  it('names the segment that gives a user their value, and the read that turns it into 0', async () => {
    const root = codebase();
    const client = flagsmith([{ name: 'discount_percent', id: 1, value: '12.5' }, { name: 'new_checkout', id: 2, value: null }, { name: 'unused_flag', id: 3, value: null }]);
    const result = await explainUser({ client, projectId: 1, environment: 'Production', identifier: 'sam', scan: scan(root) });
    if ('error' in result) throw new Error(result.error);
    const text = renderUser(result);
    expect(text).toContain('✗ discount_percent = on "12.5"  (segment override (beta))');
    expect(text).toContain('✗ pricing.py:5  get_integer_value() asks for an integer');
    expect(text).toContain('✓ new_checkout = on  (environment default)');
    expect(text).toContain('1 more flag(s) this user gets');
    // Problems first.
    expect(result.read[0]!.flag).toBe('discount_percent');
  });

  it('says when a value comes from an override set for that user', async () => {
    const client = flagsmith([{ name: 'new_checkout', id: 2, value: null, enabled: false }], 99);
    const result = await explainUser({ client, projectId: 1, environment: 'Production', identifier: 'jane', scan: scan(codebase()) });
    if ('error' in result) throw new Error(result.error);
    expect(renderUser(result)).toContain('new_checkout = off  (identity override (set for this user))');
    expect(renderUser(result)).toContain('hasFeature() gets disabled');
  });

  it('refuses an unknown environment', async () => {
    const result = await explainUser({ client: flagsmith([]), projectId: 1, environment: 'Staging', identifier: 'x', scan: scan(codebase()) });
    expect(result).toEqual({ error: 'No environment "Staging". Environments: Production.' });
  });
});
