import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedConfig } from '../src/config.js';
import { evenSplit, findEventCalls } from '../src/experiment/plan.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { createFlagsweepServer } from '../src/mcp/server.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PRODUCT = "import { Flagsmith } from '@flagsmith/nodejs';\nconst flagsmith = new Flagsmith({ environmentKey: 'k', enableEvents: true });\n\nexport async function product(shopper: string) {\n  const flag = await flagsmith.getExperimentFlag('buy_button', shopper);\n  return flag.value === 'buy_now' ? 'Buy now' : 'Checkout';\n}\n";
const CART_UNEXPOSED = "import { Flagsmith } from '@flagsmith/nodejs';\nconst flagsmith = new Flagsmith({ environmentKey: 'k', enableEvents: true });\n\nexport async function cart(shopper: string) {\n  const flags = await flagsmith.getIdentityFlags(shopper);\n  return flags.getFeatureValue('buy_button') === 'buy_now' ? 'Buy now' : 'Checkout';\n}\n";
const CART_EXPOSED = "import { Flagsmith } from '@flagsmith/nodejs';\nconst flagsmith = new Flagsmith({ environmentKey: 'k', enableEvents: true });\n\nexport async function cart(shopper: string) {\n  const flag = await flagsmith.getExperimentFlag('buy_button', shopper);\n  return flag.value === 'buy_now' ? 'Buy now' : 'Checkout';\n}\n";
const ORDER = "import { Flagsmith } from '@flagsmith/nodejs';\nconst flagsmith = new Flagsmith({ environmentKey: 'k', enableEvents: true });\n\nexport function order(shopper: string) {\n  flagsmith.trackEvent('purchase', { identifier: shopper });\n}\n";

function codebase(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-experiment-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

/** A stand-in Flagsmith recording every write, and a real MCP client. */
async function setup(root: string, options: { feature?: boolean; running?: boolean; answers?: boolean[] } = {}) {
  const writes: string[] = [];
  const production = { id: 2, name: 'Production', api_key: 'prod-key', project: 1 };
  const features = options.feature ? [{ id: 11, name: 'buy_button', is_archived: false }] : [];
  const flagsmith = {
    listEnvironments: async () => [{ id: 1, name: 'Development', api_key: 'dev-key', project: 1 }, production],
    listFeatures: async () => features,
    listMultivariateOptions: async () => (options.feature ? [{ id: 5, string_value: 'buy_now', integer_value: null, boolean_value: null, key: 'buy_now' }] : []),
    listExperiments: async () => (options.running ? [{ id: 3, name: 'Old test', status: 'running', feature: 11 }] : []),
    listExperimentMetrics: async () => [{ id: 1, name: 'Purchase rate', definition: { event: 'purchase' } }],
    listWarehouseConnections: async () => [],
    createWarehouseConnection: async (key: string) => { writes.push(`warehouse ${key}`); return { id: 1 }; },
    createFeature: async (_p: number, f: { name: string; initial_value: string }) => { writes.push(`feature ${f.name} = ${f.initial_value}`); return { id: 12, name: f.name }; },
    createMultivariateOption: async (_p: number, featureId: number, o: { string_value: string; key: string }) => { writes.push(`variant ${o.key} on ${featureId}`); return { id: 6 }; },
    createExperimentMetric: async (_k: string, m: { definition: { event: string } }) => { writes.push(`metric ${m.definition.event}`); return { id: 9, name: m.definition.event }; },
    createExperiment: async (key: string, e: { feature: number; metrics: unknown[]; experiment_rollout: { multivariate_feature_state_values: unknown[] } }) => {
      writes.push(`experiment on ${e.feature} in ${key}: ${JSON.stringify(e.experiment_rollout.multivariate_feature_state_values)} metrics ${JSON.stringify(e.metrics)}`);
      return { id: 4, name: 'x', status: 'created' };
    },
    startExperiment: async (key: string, id: number) => { writes.push(`start ${id} in ${key}`); return { id, name: 'buy_button: buy_now vs checkout', status: 'running' }; },
  } as unknown as FlagsmithClient;

  const config = { root, roots: [root], apiUrl: 'http://flagsmith.test/api/v1', project: 1, auth: { kind: 'api-key', key: 'test' }, staleDays: 0 } as ResolvedConfig;
  const server = createFlagsweepServer({ config, client: flagsmith });
  const client = new Client({ name: 'test-assistant', version: '1.0.0' }, { capabilities: { elicitation: {} } });
  const answers = [...(options.answers ?? [])];
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept', content: { approve: answers.shift() ?? false } }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: Boolean(r.isError), text: (r.content as { text: string }[]).map((c) => c.text).join('\n') };
  };
  return { call, writes };
}

const request = { flag: 'buy_button', control: 'checkout', variants: ['buy_now'], metric_events: ['purchase'], environment: 'Production' };

describe('setting up an experiment from a request', () => {
  it('refuses when a read shows the variant without recording an exposure, and says where and how to fix it', async () => {
    const { call, writes } = await setup(codebase({ 'product.ts': PRODUCT, 'cart.ts': CART_UNEXPOSED, 'order.ts': ORDER }));
    const result = await call('plan_experiment', request);
    expect(result.error).toBe(true);
    expect(result.text).toContain('✗ cart.ts:6 shows "buy_button" with getFeatureValue(), which records no exposure');
    expect(result.text).toContain('Read it with getExperimentFlag()');
    expect(result.text).toContain('No plan');
    expect(writes).toEqual([]);
  });

  it('refuses a variant value the code never checks for, and a metric event the code never sends', async () => {
    const { call } = await setup(codebase({ 'product.ts': PRODUCT, 'cart.ts': CART_EXPOSED }));
    const result = await call('plan_experiment', { ...request, variants: ['buyNow'], metric_events: ['signup'] });
    expect(result.error).toBe(true);
    expect(result.text).toContain('never with "buyNow": users in that variant would get the same as the control');
    expect(result.text).toContain('Nothing in the code sends the "signup" event');
  });

  it('refuses while another experiment on the flag is running', async () => {
    const { call } = await setup(codebase({ 'product.ts': PRODUCT, 'cart.ts': CART_EXPOSED, 'order.ts': ORDER }), { feature: true, running: true });
    expect((await call('plan_experiment', request)).text).toContain('Experiment "Old test" on "buy_button" is still running');
  });

  it('plans one that measures correctly, and creates and starts it only after the person approves', async () => {
    const { call, writes } = await setup(codebase({ 'product.ts': PRODUCT, 'cart.ts': CART_EXPOSED, 'order.ts': ORDER }), { answers: [false, true] });
    const planned = await call('plan_experiment', request);
    expect(planned.error).toBe(false);
    expect(planned.text).toContain('✓ Every read of "buy_button" that shows the variant records an exposure');
    expect(planned.text).toContain('✓ The code handles every variant value: "buy_now"');
    expect(planned.text).toContain('✓ "purchase" is sent at order.ts:5');
    expect(planned.text).toContain('Applying creates the event warehouse');
    const id = /Plan (experiment-[0-9a-f]+)/.exec(planned.text)![1];

    expect((await call('apply_experiment', { plan_id: id })).text).toBe('The person declined. Nothing was changed.');
    expect(writes).toEqual([]);

    const applied = await call('apply_experiment', { plan_id: id });
    expect(applied.text).toMatch(/^Started experiment #4 .* \(running\)\. \(Approved by the person\.\)/);
    expect(writes).toEqual([
      'warehouse prod-key',
      'feature buy_button = checkout',
      'variant buy_now on 12',
      'experiment on 12 in prod-key: [{"multivariate_feature_option":6,"percentage_allocation":50}] metrics [{"metric":1,"expected_direction":"increase"}]',
      'start 4 in prod-key',
    ]);
  });
});

describe('helpers', () => {
  it('finds where events are sent, in JavaScript and Python', () => {
    const root = codebase({ 'a.ts': "flagsmith.trackEvent('purchase')\n", 'b.py': 'flagsmith.track_event("purchase", identifier=i)\n' });
    expect(findEventCalls([root], ['purchase', 'signup']).get('purchase')).toEqual(['a.ts:1', 'b.py:1']);
  });

  it('splits users evenly between the control and the variants', () => {
    expect(evenSplit(1)).toBe(50);
    expect(evenSplit(2)).toBe(33.33);
  });
});
