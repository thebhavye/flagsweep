import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedConfig } from '../src/config.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import type { FeatureState } from '../src/flagsmith/types.js';
import { createFlagsweepServer } from '../src/mcp/server.js';
import { SnapshotBuilder } from './helpers.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PRICING = 'from openfeature import api\n\n\ndef quote(total, context):\n    discount = api.get_client().get_integer_value("discount_percent", 0, context)\n    return total * (1 - discount / 100)\n';
const BANNER = "import { useNumberFlagValue } from '@openfeature/react-sdk';\n\nexport function Banner() {\n  const percent = useNumberFlagValue('discount_percent', 0);\n  return <p>{percent}% off</p>;\n}\n";
const CHECKOUT = "import flagsmith from '@flagsmith/flagsmith';\n\nexport function label() {\n  if (flagsmith.hasFeature('new_checkout')) {\n    return 'new';\n  }\n  return 'old';\n}\n";

/** A codebase on disk, a stand-in Flagsmith, and a real MCP client connected to the server. */
async function setup(options: { readOnly?: boolean; elicitation?: boolean; answers?: (boolean | 'cancel')[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-mcp-'));
  dirs.push(root);
  for (const [file, text] of Object.entries({ 'pricing.py': PRICING, 'src/banner.tsx': BANNER, 'src/checkout.ts': CHECKOUT })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }

  const b = new SnapshotBuilder();
  const discount = b.feature('discount_percent');
  b.everywhere(discount, { value: 10 });
  const checkout = b.feature('new_checkout');
  b.everywhere(checkout, { enabled: true, updated_at: '2026-01-01T00:00:00Z' });
  const updates: { key: string; id: number; patch: { enabled: boolean; feature_state_value: unknown } }[] = [];
  const flagsmith = {
    getProject: async () => b.build().project,
    listEnvironments: async () => b.environments,
    listFeatures: async () => b.features,
    listTags: async () => b.tags,
    listExperiments: async () => [],
    listAllFeatureStates: async (environmentId: number) => b.states.get(environmentId) ?? [],
    updateFeatureState: async (key: string, id: number, patch: { enabled: boolean; feature_state_value: FeatureState['feature_state_value'] }) => {
      updates.push({ key, id, patch });
      const state = [...b.states.values()].flat().find((s) => s.id === id)!;
      state.enabled = patch.enabled;
      state.feature_state_value = patch.feature_state_value;
      return state;
    },
  } as unknown as FlagsmithClient;

  const config = { root, roots: [root], apiUrl: 'http://flagsmith.test/api/v1', project: 1, auth: { kind: 'api-key', key: 'test' }, staleDays: 0 } as ResolvedConfig;
  const server = createFlagsweepServer({ config, client: flagsmith, readOnly: options.readOnly });
  const client = new Client({ name: 'test-assistant', version: '1.0.0' }, { capabilities: options.elicitation === false ? {} : { elicitation: {} } });
  const answers = [...(options.answers ?? [])];
  const asked: string[] = [];
  if (options.elicitation !== false) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params.message);
      const answer = answers.shift() ?? false;
      return answer === 'cancel' ? { action: 'cancel' as const } : { action: 'accept' as const, content: { approve: answer } };
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: (result.content as { text: string }[]).map((c) => c.text).join('\n') };
  };
  const planId = (text: string) => /Plan ((?:value|clean)-[0-9a-f]+)/.exec(text)?.[1];
  return { root, client, call, planId, updates, asked, b, production: b.environments[1]! };
}

describe('Flagsweep as an MCP server', () => {
  it('offers read-only tools, and the two change tools marked destructive unless read-only', async () => {
    const { client } = await setup();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['apply_clean', 'apply_experiment', 'apply_rollout', 'apply_ship_winner', 'apply_value_change', 'audit', 'check_value', 'doctor', 'experiment_results', 'explain_flag', 'explain_user', 'plan_clean', 'plan_experiment', 'plan_rollout', 'plan_ship_winner', 'plan_value_change', 'review_changes']);
    expect(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort()).toEqual(['apply_clean', 'apply_experiment', 'apply_rollout', 'apply_ship_winner', 'apply_value_change']);
    const readOnly = await setup({ readOnly: true });
    expect((await readOnly.client.listTools()).tools.map((t) => t.name)).not.toContain('apply_value_change');
  });

  it('refuses to plan a value that breaks the code, and suggests values that work', async () => {
    const { call } = await setup();
    const result = await call('plan_value_change', { flag: 'discount_percent', value: '12.5', environment: 'Production' });
    expect(result.error).toBe(true);
    expect(result.text).toContain('pricing.py:5  get_integer_value() asks for an integer');
    expect(result.text).toContain('Values that work instead: 12, 13.');
    expect(result.text).toContain('No plan');
  });

  it('changes Flagsmith only after the person approves, and exactly as planned', async () => {
    const { call, planId, updates, asked, production } = await setup({ answers: [false, true] });
    const plan = planId((await call('plan_value_change', { flag: 'discount_percent', value: '13', environment: 'Production' })).text)!;
    expect(plan).toMatch(/^value-/);

    const declined = await call('apply_value_change', { plan_id: plan });
    expect(declined).toEqual({ error: true, text: 'The person declined. Nothing was changed.' });
    expect(updates).toEqual([]);

    const approved = await call('apply_value_change', { plan_id: plan });
    expect(approved.text).toContain('now on 13. (Approved by the person.)');
    expect(updates.map((u) => [u.key, u.patch])).toEqual([[production.api_key, { enabled: true, feature_state_value: 13 }]]);
    expect(asked[1]).toMatch(/Set discount_percent in Production from on 10 to on 13\?/);
    // A plan is carried out once.
    expect((await call('apply_value_change', { plan_id: plan })).text).toMatch(/No current value plan/);
  });

  it('tells a dismissed or unshown approval prompt apart from a no, and keeps the plan', async () => {
    const { call, planId, updates } = await setup({ answers: ['cancel', true] });
    const plan = planId((await call('plan_value_change', { flag: 'discount_percent', value: '13', environment: 'Production' })).text)!;
    const dismissed = await call('apply_value_change', { plan_id: plan });
    expect(dismissed.error).toBe(true);
    expect(dismissed.text).toMatch(/^No one answered the approval prompt/);
    expect(updates).toEqual([]);
    expect((await call('apply_value_change', { plan_id: plan })).text).toContain('now on 13. (Approved by the person.)');
  });

  it("refuses a plan when the flag changed in Flagsmith after it was made", async () => {
    const { call, planId, updates, b, production } = await setup({ answers: [true] });
    const plan = planId((await call('plan_value_change', { flag: 'discount_percent', value: '13', environment: 'Production' })).text)!;
    b.states.get(production.id)![0]!.feature_state_value = 11; // someone else changed it
    const result = await call('apply_value_change', { plan_id: plan });
    expect(result.text).toMatch(/changed in Production since the plan was made. Nothing was changed/);
    expect(updates).toEqual([]);
  });

  it("relies on the client's own permission prompt when it can't ask the person directly", async () => {
    const { call, planId, updates } = await setup({ elicitation: false });
    const plan = planId((await call('plan_value_change', { flag: 'discount_percent', value: '13', environment: 'Production' })).text)!;
    expect((await call('apply_value_change', { plan_id: plan })).text).toContain("Approved through the client's tool permission prompt.");
    expect(updates).toHaveLength(1);
  });

  it('removes a finished flag from the code: the exact diff shown, after approval, and not if the file changed', async () => {
    const { root, call, planId } = await setup({ answers: [true, true] });
    const planned = await call('plan_clean', { flag: 'new_checkout' });
    expect(planned.error).toBe(false);
    expect(planned.text).toContain("-  if (flagsmith.hasFeature('new_checkout')) {");
    const plan = planId(planned.text)!;
    expect((await call('apply_clean', { plan_id: plan })).text).toMatch(/^Updated 1 file\(s\): src\/checkout.ts/);
    expect(readFileSync(path.join(root, 'src/checkout.ts'), 'utf8')).toBe("export function label() {\n  return 'new';\n}\n");

    // A second flag removal whose file is edited between plan and apply.
    writeFileSync(path.join(root, 'src/checkout.ts'), CHECKOUT);
    const again = planId((await call('plan_clean', { flag: 'new_checkout' })).text)!;
    writeFileSync(path.join(root, 'src/checkout.ts'), CHECKOUT + '// edited\n');
    expect((await call('apply_clean', { plan_id: again })).text).toMatch(/changed since the plan was made. Nothing was written/);
    expect(readFileSync(path.join(root, 'src/checkout.ts'), 'utf8')).toContain('// edited');
  });

  it('refuses to plan removing a flag the code and Flagsmith disagree about', async () => {
    const { call, b, production } = await setup();
    b.states.get(production.id)![0]!.feature_state_value = '12.5';
    const result = await call('plan_clean', { flag: 'discount_percent' });
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/Not removing "discount_percent"/);
  });
});
