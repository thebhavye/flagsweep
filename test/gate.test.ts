import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { GATE_MATCHER, gateCall, hookOutput, operationOf, parseOfficialCall, storedValue } from '../src/gate/official.js';
import { installGateHook } from '../src/gate/install.js';
import { scanAll } from '../src/scan/index.js';
import { SnapshotBuilder } from './helpers.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flagsweep-gate-'));
  dirs.push(dir);
  return dir;
};

const PRICING = 'from openfeature import api\n\n\ndef quote(total, context):\n    discount = api.get_client().get_integer_value("discount_percent", 0, context)\n    return total * (1 - discount / 100)\n';
const BANNER = "import { useNumberFlagValue } from '@openfeature/react-sdk';\n\nexport function Banner() {\n  const percent = useNumberFlagValue('discount_percent', 0);\n  return <p>{percent}% off</p>;\n}\n";

function setup() {
  const root = tempDir();
  for (const [file, text] of Object.entries({ 'pricing.py': PRICING, 'src/banner.tsx': BANNER })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  const b = new SnapshotBuilder();
  const discount = b.feature('discount_percent');
  b.everywhere(discount, { value: 10 });
  const unread = b.feature('promo_strip');
  b.everywhere(unread, { value: 'Sale!' });
  const client = {
    getProject: async () => b.build().project,
    listEnvironments: async () => b.environments,
    listFeatures: async () => b.features,
    listAllFeatureStates: async (environmentId: number) => b.states.get(environmentId) ?? [],
    listSegments: async () => [{ id: 7, name: 'beta users' }],
    getFeatureSegment: async () => ({ id: 70, segment: 7, priority: 0 }),
  } as unknown as FlagsmithClient;
  const production = b.environments[1]!;
  const productionState = (b.states.get(production.id) ?? []).find((s) => s.feature === discount.id)!;
  const context = { client, projectId: 1, references: scanAll([root]).references };
  return { b, client, production, productionState, discount, unread, context };
}

describe("parsing calls to Flagsmith's MCP server", () => {
  it('recognises its write tools under any server name, and nothing else', () => {
    expect(operationOf('mcp__flagsmith__update_feature_state')).toBe('update_feature_state');
    expect(operationOf('mcp__my_flags__create_segment_override')).toBe('create_segment_override');
    expect(operationOf('mcp__flagsmith__list_project_features')).toBeUndefined();
    expect(new RegExp(`^${GATE_MATCHER}$`).test('mcp__flagsmith__update_feature_state')).toBe(true);
  });

  it('reads typed values the way Flagsmith stores them', () => {
    expect(storedValue({ type: 'unicode', string_value: '10' })).toBe('10');
    expect(storedValue({ type: 'int', integer_value: 12 })).toBe(12);
    expect(storedValue({ type: 'bool', boolean_value: false })).toBe(false);
    expect(storedValue({ integer_value: 3 })).toBe(3);
  });

  it('stores a plain decimal as text, as Flagsmith does (an assistant sent 12.5; Flagsmith stored "12.5")', () => {
    expect(storedValue(12.5)).toBe('12.5');
    expect(storedValue(12)).toBe(12);
    expect(storedValue(3_000_000_000)).toBe('3000000000');
    expect(storedValue(true)).toBe(true);
    expect(storedValue('10')).toBe('10');
  });

  it('reads arguments flattened, nested under body, or sent as JSON text', () => {
    const flat = parseOfficialCall('mcp__flagsmith__update_feature_state', { id: 42, environment: 2, feature: 5, enabled: true, feature_state_value: { type: 'unicode', string_value: '12.5' } });
    expect(flat).toMatchObject({ stateId: 42, environment: 2, featureId: 5, enabled: true, value: { stored: '12.5' } });
    const nested = parseOfficialCall('mcp__flagsmith__create_segment_override', { environment_api_key: 'key', feature_pk: '5', body: JSON.stringify({ feature_segment: { segment: 7 }, feature_state_value: { type: 'int', integer_value: 3 } }) });
    expect(nested).toMatchObject({ environment: 'key', featureId: 5, segmentId: 7, value: { stored: 3 } });
    expect(nested?.stateId).toBeUndefined();
  });

  it("uses the path's id, as the official server names it, over a body id", () => {
    // Argument names as listed by Flagsmith's MCP server (FastMCP from its OpenAPI spec).
    const call = parseOfficialCall('mcp__flagsmith__update_environment_feature_state', { environment_api_key: 'key', id__path: 42, id: 1, feature: 5, feature_state_value: { type: 'int', integer_value: 3 } });
    expect(call).toMatchObject({ stateId: 42, environment: 'key', featureId: 5 });
  });
});

describe('the gate', () => {
  it('blocks 12.5, explains both broken reads, and gives typed values that work', async () => {
    const { context, productionState } = setup();
    const call = parseOfficialCall('mcp__flagsmith__update_feature_state', { id: productionState.id, feature_state_value: { type: 'unicode', string_value: '12.5' } })!;
    const result = await gateCall(call, context);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('pricing.py:5  get_integer_value() asks for an integer');
    expect(result.reason).toContain('src/banner.tsx:4');
    expect(result.reason).toContain("Values that work: 12 or 13. Send it as feature_state_value 12 or typed, {\"type\":\"int\",\"integer_value\":12} or {\"type\":\"int\",\"integer_value\":13}.");
    expect(JSON.parse(hookOutput(result)!).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
  });

  it('blocks the exact call Claude made through the official server: a plain 12.5', async () => {
    const { context, productionState, production } = setup();
    const call = parseOfficialCall('mcp__flagsmith__update_environment_feature_state', { environment_api_key: production.api_key, id__path: productionState.id, feature: 11, environment: production.id, enabled: true, feature_state_value: 12.5 })!;
    const result = await gateCall(call, context);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('the text "12.5"');
  });

  it('blocks the text "10", which the dashboard would never store but an agent can', async () => {
    const { context, productionState } = setup();
    const call = parseOfficialCall('update_feature_state', { id: productionState.id, feature_state_value: { type: 'unicode', string_value: '10' } })!;
    const result = await gateCall(call, context);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('the text "10"');
    expect(result.reason).toContain('{"type":"int","integer_value":10}');
  });

  it('leaves a safe change to the normal permission prompt: it never approves anything itself', async () => {
    const { context, productionState } = setup();
    const call = parseOfficialCall('update_feature_state', { id: productionState.id, feature_state_value: { type: 'int', integer_value: 13 } })!;
    const result = await gateCall(call, context);
    expect(result.decision).toBe('pass');
    expect(hookOutput(result)).toBeUndefined();
  });

  it('checks a new segment override, naming the segment', async () => {
    const { context, production, discount } = setup();
    const call = parseOfficialCall('create_segment_override', { environment_api_key: production.api_key, feature_pk: discount.id, feature_segment: { segment: 7 }, feature_state_value: { type: 'unicode', string_value: '12.5' } })!;
    const result = await gateCall(call, context);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('beta users');
  });

  it('passes a flag the code never reads, and asks the person when it cannot tell what a call changes', async () => {
    const { context, b, production, unread } = setup();
    const unreadState = (b.states.get(production.id) ?? []).find((s) => s.feature === unread.id)!;
    expect((await gateCall(parseOfficialCall('update_feature_state', { id: unreadState.id, feature_state_value: { type: 'unicode', string_value: 'x' } })!, context)).decision).toBe('pass');
    expect((await gateCall(parseOfficialCall('update_feature_state', { id: 99999 })!, context)).decision).toBe('ask');
  });
});

describe('installing the gate', () => {
  it('adds the hook to Claude Code settings, keeps everything else, and replaces only its own entry', () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, '.claude'));
    writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] } }));
    const options = { dir, roots: [dir], command: { kind: 'npx' as const }, matcher: GATE_MATCHER };
    expect(installGateHook(options).replaced).toBe(false);
    expect(installGateHook(options).replaced).toBe(true);
    const settings = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(settings.model).toBe('opus');
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] },
      { matcher: GATE_MATCHER, hooks: [{ type: 'command', command: 'npx -y -p flagsweep flagsweep-gate .' }] },
    ]);
  });
});
