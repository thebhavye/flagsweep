// End to end, against a real self-hosted Flagsmith (see global-setup.ts):
// the built CLI as a user runs it, real HTTP, real webhooks, real file
// rewrites. Run with `npm run test:e2e` (needs Docker).

import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { AuditResult } from '../../src/analyze/classify.js';
import { CONTRACT_START } from '../../src/analyze/contract.js';
import { FlagsmithClient } from '../../src/flagsmith/client.js';
import { STALE_TAG } from '../../src/flagsmith/sync.js';
import type { Environment, Feature, FeatureState } from '../../src/flagsmith/types.js';
import { startGuard } from '../../src/guard/server.js';
import { scan } from '../../src/scan/index.js';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI = path.join(ROOT, 'dist', 'cli.js');
const { apiUrl, apiKey, projectId } = inject('e2e');
const client = new FlagsmithClient({ apiUrl, auth: { kind: 'api-key', key: apiKey } });
const env = { ...process.env, FLAGSMITH_API_URL: apiUrl, FLAGSMITH_API_KEY: apiKey, FLAGSMITH_PROJECT_ID: String(projectId), FLAGSMITH_TOKEN: '' };

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A fresh copy of the demo shop to work on. */
function shop(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'flagsweep-e2e-shop-'));
  dirs.push(dir);
  cpSync(path.join(ROOT, 'examples', 'demo-shop'), dir, { recursive: true });
  return dir;
}

function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [CLI, ...args], { env, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

let environments: Environment[];
let production: Environment;
const feature = async (name: string): Promise<Feature> => (await client.listFeatures(projectId)).find((f) => f.name === name)!;
const productionState = async (name: string): Promise<FeatureState> => {
  const f = await feature(name);
  return (await client.listAllFeatureStates(production.id)).find((s) => s.feature === f.id && s.identity === null && s.feature_segment === null)!;
};

beforeAll(async () => {
  environments = await client.listEnvironments(projectId);
  production = environments.find((e) => e.name === 'Production')!;
});

describe('audit', () => {
  it('classifies every flag in the demo shop against the live instance', async () => {
    const { code, stdout } = await cli('audit', shop(), '--stale-days', '0', '--format', 'json');
    expect(code).toBe(0);
    const audit = JSON.parse(stdout) as AuditResult;
    const status = (name: string) => audit.flags.find((f) => f.flag === name);
    expect(status('new_checkout')?.status).toBe('stale');
    expect(status('dark_mode')?.status).toBe('live'); // on in Development, off in Production
    expect(status('serch_v2')?.status).toBe('missing');
    expect(status('holiday_banner')?.status).toBe('unused');
    // The Python pricing service compares with "Express"; Flagsmith serves "express" and "standard".
    expect(status('shipping_tier')?.mismatches.map((m) => m.kind)).toEqual(['comparison']);
    // At 10, the React banner and the Python service agree.
    expect(status('discount_percent')?.mismatches).toEqual([]);
  });

  it('fails CI on errors', async () => {
    expect((await cli('audit', shop(), '--stale-days', '0', '--fail-on', 'error')).code).toBe(1);
  });
});

describe('doctor', () => {
  it('confirms the setup, including a real signed test webhook from Flagsmith to this machine', async () => {
    const port = Number(process.env.FLAGSWEEP_E2E_DOCTOR_PORT ?? 8798);
    const { code, stdout } = await cli('doctor', shop(), '--webhook-url', `http://host.docker.internal:${port}/`);
    expect(code).toBe(0);
    const plain = stdout.replace(/\u001b\[[0-9;]*m/g, '');
    expect(plain).toMatch(/✓ Flagsmith {2}Connected to/);
    expect(plain).toContain('✓ Guard webhooks  Flagsmith delivered a signed test webhook');
  });

  it("names Flagsmith's private-address block when the URL is localhost", async () => {
    const { code, stdout } = await cli('doctor', shop(), '--webhook-url', 'http://127.0.0.1:8797/');
    expect(code).toBe(1);
    expect(stdout).toContain('SSRF_ALLOWED_HOSTS=127.0.0.1');
  });
});

describe('check', () => {
  it('rejects a value that would break the code before it is saved, and accepts one that would not', async () => {
    const bad = await cli('check', 'discount_percent', '12.5', shop(), '--env', 'Production');
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('get_integer_value() asks for an integer');
    expect(bad.stdout).toContain('discount-banner.tsx:5');
    const good = await cli('check', 'discount_percent', '15', shop(), '--env', 'Production');
    expect(good.code).toBe(0);
    expect(good.stdout).toContain('Safe for the code here');
    // Nothing was changed in Flagsmith.
    expect((await productionState('discount_percent')).feature_state_value).toMatchObject({ integer_value: 10 });
  });
});

describe('describe', () => {
  it("writes each flag's code requirements into Flagsmith, and a second run changes nothing", async () => {
    const dir = shop();
    expect((await cli('describe', dir, '--yes')).code).toBe(0);
    const description = (await feature('discount_percent')).description ?? '';
    expect(description).toContain(CONTRACT_START);
    expect(description).toContain('get_integer_value(), default 0: needs a whole number');
    expect((await cli('describe', dir, '--yes')).stdout).toContain('already matches');
  });
});

describe('scan --push and audit --tag', () => {
  it("moves a flag's Flagsmith lifecycle stage to live once its code references are sent", async () => {
    const { code } = await cli('scan', shop(), '--push', '--repository-url', 'https://example.test/demo-shop');
    expect(code).toBe(0);
    const listed = await client.listFeatures(projectId, { environment: production.id });
    expect(listed.find((f) => f.name === 'new_checkout')?.lifecycle_stage).toBe('live');
  });

  it('tags the stale flags in Flagsmith', async () => {
    expect((await cli('audit', shop(), '--stale-days', '0', '--tag', '--yes')).code).toBe(0);
    const tag = (await client.listTags(projectId)).find((t) => t.label === STALE_TAG.label)!;
    expect((await feature('new_checkout')).tags).toContain(tag.id);
    expect((await feature('dark_mode')).tags).not.toContain(tag.id);
  });
});

describe('clean --write', () => {
  it('removes a stale flag from the code on disk, and nothing reads it afterwards', async () => {
    const dir = shop();
    const { code, stdout } = await cli('clean', 'new_checkout', dir, '--stale-days', '0', '--write', '--yes');
    expect(code).toBe(0);
    expect(stdout).toContain('src/checkout.tsx');
    const checkout = readFileSync(path.join(dir, 'src', 'checkout.tsx'), 'utf8');
    expect(checkout).not.toContain('NEW_CHECKOUT');
    expect(checkout).not.toContain('legacyTotal');
    expect(scan(dir).references.filter((r) => r.flag === 'new_checkout')).toEqual([]);
  });

  it('refuses, with a failing exit code, a flag that is still in use', async () => {
    // shipping_tier serves "express" in Development and "standard" in Production.
    const { code, stdout } = await cli('clean', 'shipping_tier', shop(), '--stale-days', '0');
    expect(code).toBe(1);
    expect(stdout).toMatch(/Not removing "shipping_tier": it is live/);
  });
});

describe('mcp', () => {
  it('lets an AI assistant change a flag over MCP only after a check and the person approving', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const transport = new StdioClientTransport({ command: 'node', args: [CLI, 'mcp', shop()], env: env as Record<string, string>, stderr: 'ignore' });
    const assistant = new Client({ name: 'e2e-assistant', version: '1.0.0' }, { capabilities: { elicitation: {} } });
    assistant.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept', content: { approve: true } }));
    await assistant.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await assistant.callTool({ name, arguments: args });
      return { error: Boolean(r.isError), text: (r.content as { text: string }[]).map((c) => c.text).join('\n') };
    };
    try {
      const bad = await call('plan_value_change', { flag: 'discount_percent', value: '12.5', environment: 'Production' });
      expect(bad.error).toBe(true);
      expect(bad.text).toContain('Values that work instead: 12, 13.');

      const plan = /Plan (value-[0-9a-f]+)/.exec((await call('plan_value_change', { flag: 'discount_percent', value: '13', environment: 'Production' })).text)![1]!;
      expect((await call('apply_value_change', { plan_id: plan })).text).toContain('now on 13. (Approved by the person.)');
      expect((await productionState('discount_percent')).feature_state_value).toMatchObject({ integer_value: 13 });

      const back = /Plan (value-[0-9a-f]+)/.exec((await call('plan_value_change', { flag: 'discount_percent', value: '10', environment: 'Production' })).text)![1]!;
      await call('apply_value_change', { plan_id: back });
      expect((await productionState('discount_percent')).feature_state_value).toMatchObject({ integer_value: 10 });
    } finally {
      await assistant.close();
    }
  });
});

describe('guard', () => {
  it('catches a breaking dashboard change from a real signed webhook, rolls it back, and cleans up its webhooks', async () => {
    const port = Number(process.env.FLAGSWEEP_E2E_GUARD_PORT ?? 8799);
    const target = `http://host.docker.internal:${port}/`;
    const guard = await startGuard({ roots: [shop()], client, projectId, port, register: target, revert: true, log: () => {} });
    try {
      const state = await productionState('discount_percent');
      await client.updateFeatureState(production.api_key, state.id, { enabled: true, feature_state_value: '12.5' });

      const deadline = Date.now() + 90_000;
      while (!guard.events.some((e) => e.action === 'fixed') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
      await guard.idle();

      // Flagsmith's task processor can deliver a webhook for an earlier, safe change
      // once the guard has registered: that one is "ok", and not what this test is about.
      const actions = guard.events.map((e) => e.action).reverse().filter((a) => a !== 'ok');
      expect(actions).toEqual(['reverted', 'fixed']);
      const caught = guard.events.find((e) => e.action === 'reverted')!;
      expect(caught.verdict!.introduced.map((m) => `${m.kind} ${m.file}`)).toEqual(['type pricing/pricing.py', 'disagreement src/discount-banner.tsx']);
      expect((await productionState('discount_percent')).feature_state_value).toMatchObject({ integer_value: 10 });
    } finally {
      await guard.close();
    }
    for (const environment of environments) {
      expect((await client.listWebhooks(environment.api_key)).filter((w) => w.url === target)).toEqual([]);
    }
  });
});

/** The gate's hook entry, as Claude Code runs it: the tool call on stdin, a decision (or nothing) on stdout. */
function hook(event: unknown, root: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile('node', [path.join(ROOT, 'dist', 'gate', 'hook.js'), root], { env }, (error, stdout) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout });
    });
    child.stdin!.end(JSON.stringify(event));
  });
}

describe('gate', () => {
  it('blocks a breaking `flagsmith flag update` from an agent, and lets a safe one and other commands through', async () => {
    const root = shop();
    const bash = (command: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
    const bad = await hook(bash(`export FLAGSMITH_ENVIRONMENT=${production.api_key}; flagsmith flag update discount_percent --value 12.5 --yes`), root);
    const decision = JSON.parse(bad.stdout).hookSpecificOutput;
    expect(decision.permissionDecision).toBe('deny');
    expect(decision.permissionDecisionReason).toContain("12.5 isn't a whole number, so the CLI stores it as text.");
    expect(decision.permissionDecisionReason).toContain('flagsmith flag update discount_percent --value 12');
    expect((await hook(bash(`flagsmith flag update discount_percent --value 13 -e ${production.api_key}`), root)).stdout).toBe('');
    expect((await hook(bash('git status && ls'), root)).stdout).toBe('');
    // Nothing reached Flagsmith: the hook only decides.
    expect((await productionState('discount_percent')).feature_state_value).toMatchObject({ integer_value: 10 });
  });

  it("blocks the same change sent through Flagsmith's own MCP server", async () => {
    const state = await productionState('discount_percent');
    const { stdout } = await hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__flagsmith__update_environment_feature_state', tool_input: { environment_api_key: production.api_key, id__path: state.id, feature_state_value: 12.5 } }, shop());
    expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('user', () => {
  it('says which value one user gets for each flag the code reads, and why', async () => {
    const { stdout } = await cli('user', 'e2e-shopper-1', shop(), '--env', 'Production');
    expect(stdout).toContain('What e2e-shopper-1 gets in Production');
    expect(stdout).toMatch(/discount_percent = on 10/);
  });
});

describe('results', () => {
  it('names the problem when a flag has no experiment', async () => {
    const { code, stderr } = await cli('results', 'discount_percent', shop(), '--env', 'Production');
    expect(code).toBe(2);
    expect(stderr).toContain('No experiment on "discount_percent" in Production.');
  });
});

describe('rollout', () => {
  it('turns a flag on for a share of users through a percentage segment, then rolls it back', async () => {
    const root = shop();
    const evaluate = async (n: number) => {
      let on = 0;
      for (let i = 0; i < n; i++) {
        const flags = await client.identityFlags(environments.find((e) => e.name === "Development")!.api_key, `e2e-rollout-${i}`);
        if (flags.find((f) => f.feature.name === 'free_shipping')?.enabled) on++;
      }
      return on;
    };
    const step = await cli('rollout', 'free_shipping', '30', root, '--env', 'Development', '--yes');
    expect(step.stdout).toContain('is on for 30% of users in Development');
    const on = await evaluate(60);
    expect(on).toBeGreaterThan(5);
    expect(on).toBeLessThan(35);
    const back = await cli('rollout', 'free_shipping', '0', root, '--env', 'Development', '--yes');
    expect(back.stdout).toContain('is on for 0% of users in Development');
    expect(await evaluate(20)).toBe(0);
  });
});

describe('init', () => {
  it('starts an app whose flags it creates in Flagsmith, and the audit finds them read in its code', async () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'flagsweep-e2e-init-')), 'app');
    dirs.push(path.dirname(dir));
    const made = await cli('init', dir, '--create-flags', '--yes');
    expect(made.code).toBe(0);
    expect(made.stdout).toMatch(/Created .*new_welcome/);
    const names = (await client.listFeatures(projectId)).map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['new_welcome', 'signup_cta']));
    const audit = JSON.parse((await cli('audit', dir, '--format', 'json')).stdout) as AuditResult;
    expect(audit.flags.map((f) => f.flag)).toEqual(expect.arrayContaining(['new_welcome', 'signup_cta']));
  });
});
