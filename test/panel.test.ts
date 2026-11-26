import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedConfig } from '../src/config.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { startPanel, type RunningPanel } from '../src/panel/index.js';

const running: RunningPanel[] = [];
afterAll(async () => { for (const p of running) await p.close(); });

/** A stand-in Flagsmith with one flag whose Production default the panel saves. */
function setup() {
  const saved: unknown[] = [];
  let state = { id: 7, feature: 1, enabled: false, feature_state_value: null, identity: null, feature_segment: null };
  const client = {
    listEnvironments: async () => [{ id: 2, name: 'Production', api_key: 'prod-key', project: 1 }, { id: 3, name: 'Versioned', api_key: 'v-key', project: 1, use_v2_feature_versioning: true }],
    listAllFeatureStates: async () => [state],
    updateFeatureState: async (key: string, id: number, patch: { enabled: boolean }) => { saved.push([key, id, patch]); state = { ...state, enabled: patch.enabled }; return state; },
  } as unknown as FlagsmithClient;
  const config = { root: '.', roots: [process.cwd() + '/test/fixtures/js-app'], staleDays: 0 } as unknown as ResolvedConfig;
  return { client, config, saved };
}

async function start() {
  const { client, config, saved } = setup();
  const panel = await startPanel({ config, client, projectId: 1, port: 0 });
  running.push(panel);
  const call = (path: string, body?: unknown, token = panel.token) => fetch(panel.url.replace(/\/$/, '') + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Flagsweep-Token': token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { panel, call, saved };
}

describe('flagsweep panel', () => {
  it('serves the page on 127.0.0.1 with its session token, and refuses API calls without it', async () => {
    const { panel, call } = await start();
    expect(panel.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await (await fetch(panel.url)).text();
    expect(page).toContain(`const TOKEN = ${JSON.stringify(panel.token)};`);
    expect((await call('/api/state', undefined, 'wrong')).status).toBe(403);
    expect((await call('/api/save', { change: {} }, '')).status).toBe(403);
  });

  it('saves a confirmed change, and refuses one Flagsmith changed in the meantime', async () => {
    const { call, saved } = await start();
    const change = { flag: 'dark_mode', environment: { id: 2 }, stateId: 7, from: { enabled: false, value: null }, to: { enabled: true, value: null } };
    const first = await (await call('/api/save', { change })).json();
    expect(first).toEqual({ message: 'Saved: dark_mode in Production is now on.', saved: true });
    expect(saved).toEqual([['prod-key', 7, { enabled: true, feature_state_value: null }]]);
    const again = await (await call('/api/save', { change })).json();
    expect(again.saved).toBe(false);
    expect(again.message).toMatch(/changed in Production since you looked/);
  });

  it('refuses to check a change in an environment with feature versioning', async () => {
    const { call } = await start();
    const response = await call('/api/check', { flag: 'dark_mode', environmentId: 3, stateId: 7, from: { enabled: false, value: null }, enabled: true });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/feature versioning/);
  });
});
