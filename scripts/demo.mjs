#!/usr/bin/env node
// One command from nothing to a full Flagsweep demo:
//
//   npm run demo
//
// 1. starts self-hosted Flagsmith in Docker (infra/docker-compose.yml)
// 2. creates a local admin user (password generated, saved to infra/demo-admin.env)
// 3. seeds the "Demo Shop" project and its flags (infra/seed-demo.mjs)
// 4. creates and starts the checkout-button A/B test (infra/setup-experiment.mjs)
// 5. sends 4,000 shoppers through the official Flagsmith Node SDK (examples/traffic)
// 6. has Flagsmith compute the results
// 7. copies the demo app to demo-workspace/ for Flagsweep to work on
//
// Every step is safe to re-run. FLAGSMITH_PORT picks the port (default 8000).

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = process.env.FLAGSMITH_PORT ?? '8000';
const HOST = `http://localhost:${PORT}`;
const API = `${HOST}/api/v1`;
const PROJECT_NAME = process.env.COMPOSE_PROJECT_NAME ?? 'flagsweep';
// One set of credentials per port, so a second instance never overwrites the first's.
const suffix = PORT === '8000' ? '' : `.${PORT}`;
const ADMIN_FILE = path.join(ROOT, 'infra', `demo-admin${suffix}.env`);
const DEMO_ENV = path.join(ROOT, 'infra', `demo${suffix}.env`);
const ENV_HINT = path.relative(ROOT, DEMO_ENV).split(path.sep).join('/');
const WORKSPACE = path.join(ROOT, 'demo-workspace');

const step = (n, text) => console.log(`\n\x1b[1m${n}. ${text}\x1b[0m`);
const run = (command, args, options = {}) => {
  // On Windows npm is a .cmd script that needs a shell; pass one string (the
  // arguments are fixed, never user input) rather than an args array.
  const viaShell = process.platform === 'win32' && command === 'npm';
  const result = viaShell
    ? spawnSync([command, ...args].join(' '), { stdio: 'inherit', cwd: ROOT, shell: true, ...options })
    : spawnSync(command, args, { stdio: 'inherit', cwd: ROOT, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (exit ${result.status})`);
};
const readEnv = (file) => Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url, label, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs;
  let dots = 0;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) {
        if (dots) process.stdout.write('\n');
        return;
      }
    } catch {
      // not up yet
    }
    process.stdout.write(dots++ % 10 === 0 ? `   waiting for ${label}` : '.');
    await sleep(3000);
  }
  throw new Error(`${label} didn't come up within ${timeoutMs / 60000} minutes. Check: docker compose -p ${PROJECT_NAME} logs flagsmith`);
}

async function json(method, url, { token, apiKey, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Token ${token}`;
  if (apiKey) headers.Authorization = `Api-Key ${apiKey}`;
  // Flagsmith's server closes idle keep-alive connections after ~2s; a request
  // can land on one just as it closes ("other side closed"). GETs are safe to
  // retry; writes are not retried, so they can't happen twice.
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : undefined };
    } catch (error) {
      if (method !== 'GET' || attempt >= 3) throw error;
      await sleep(300 * (attempt + 1));
    }
  }
}

// ---------------------------------------------------------------------------

step(0, 'Building Flagsweep');
run('npm', ['run', 'build', '--silent']);

step(1, `Starting self-hosted Flagsmith on ${HOST}`);
try {
  execFileSync('docker', ['info'], { stdio: 'ignore' });
} catch {
  throw new Error('Docker is not running. Start Docker Desktop (or the Docker daemon) and try again.');
}
run('docker', ['compose', '-f', 'infra/docker-compose.yml', '-p', PROJECT_NAME, 'up', '-d'], { env: { ...process.env, FLAGSMITH_PORT: PORT } });
await waitFor(`${HOST}/health/liveness/`, 'Flagsmith (the first start runs database migrations, a few minutes)');

step(2, 'Local admin user');
let token;
if (existsSync(ADMIN_FILE) && readEnv(ADMIN_FILE).FLAGSMITH_API_URL === API) {
  const { FLAGSMITH_ADMIN_EMAIL: email, FLAGSMITH_ADMIN_PASSWORD: password } = readEnv(ADMIN_FILE);
  const login = await json('POST', `${API}/auth/login/`, { body: { email, password } });
  if (!login.ok) throw new Error(`Could not log in as ${email} (${login.status}). Delete infra/demo-admin.env and the Docker volume to start over.`);
  token = login.body.key;
  console.log(`   logged in as ${email}`);
} else {
  const email = 'admin@flagsweep.test';
  const password = `Fs-${randomBytes(12).toString('base64url')}`;
  const signup = await json('POST', `${API}/auth/users/`, { body: { email, password, re_password: password, first_name: 'Demo', last_name: 'Admin' } });
  if (!signup.ok) throw new Error(`Could not create ${email} (${signup.status}: ${JSON.stringify(signup.body)}). If it already exists, restore infra/demo-admin.env.`);
  token = signup.body.key;
  writeFileSync(ADMIN_FILE, `FLAGSMITH_API_URL=${API}\nFLAGSMITH_ADMIN_EMAIL=${email}\nFLAGSMITH_ADMIN_PASSWORD=${password}\n`, { mode: 0o600 });
  console.log(`   created ${email}; password saved in ${path.relative(ROOT, ADMIN_FILE)} (dashboard: ${HOST})`);
}

step(3, 'Seeding the "Demo Shop" project');
run('node', ['infra/seed-demo.mjs'], { env: { ...process.env, FLAGSMITH_TOKEN: token, FLAGSMITH_API_URL: API, FLAGSWEEP_DEMO_ENV: DEMO_ENV }, stdio: ['ignore', 'ignore', 'inherit'] });
const demo = readEnv(DEMO_ENV);
const managementEnv = { ...process.env, FLAGSMITH_API_URL: API, FLAGSMITH_API_KEY: demo.FLAGSMITH_API_KEY, FLAGSMITH_PROJECT_ID: demo.FLAGSMITH_PROJECT_ID };

step(4, 'A/B test: "Checkout" vs "Buy now" on the checkout button');
const setup = spawnSync('node', ['infra/setup-experiment.mjs'], { cwd: ROOT, env: managementEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
if (setup.status !== 0) throw new Error('Experiment setup failed.');
const { experimentId, environmentKey } = JSON.parse(setup.stdout.trim().split('\n').pop());
const experimentUrl = `${API}/environments/${environmentKey}/experiments/${experimentId}`;

const existing = await json('GET', `${experimentUrl}/results/`, { apiKey: demo.FLAGSMITH_API_KEY });
if (existing.body?.results?.payload) {
  console.log('   results already computed; skipping traffic');
} else {
  step(5, 'Sending 4,000 shoppers through the official Flagsmith Node SDK');
  const traffic = path.join(ROOT, 'examples', 'traffic');
  if (!existsSync(path.join(traffic, 'node_modules'))) run('npm', ['install', '--no-audit', '--no-fund', '--silent'], { cwd: traffic });
  run('node', ['simulate.mjs', environmentKey, '4000'], { cwd: traffic, env: { ...process.env, FLAGSMITH_HOST: HOST } });

  step(6, 'Flagsmith computes the results');
  await sleep(2000); // let the last event batch land
  const refresh = await json('POST', `${experimentUrl}/results/refresh/`, { apiKey: demo.FLAGSMITH_API_KEY });
  if (!refresh.ok && refresh.status !== 429) throw new Error(`Results refresh failed (${refresh.status}).`);
  for (let i = 0; i < 60; i++) {
    const r = await json('GET', `${experimentUrl}/results/`, { apiKey: demo.FLAGSMITH_API_KEY });
    if (r.body?.results?.payload) break;
    await sleep(3000);
  }
}
const results = (await json('GET', `${experimentUrl}/results/`, { apiKey: demo.FLAGSMITH_API_KEY })).body?.results?.payload;
const inference = results?.metrics?.[0]?.inference ?? {};
for (const [variant, stats] of Object.entries(inference)) {
  if (stats) console.log(`   ${variant}: ${(stats.chance_to_win * 100).toFixed(2)}% chance to beat control, ${(stats.lift * 100).toFixed(1)}% lift`);
}

step(7, 'Demo app ready in demo-workspace/');
rmSync(WORKSPACE, { recursive: true, force: true });
cpSync(path.join(ROOT, 'examples', 'demo-shop'), WORKSPACE, { recursive: true });

// ---------------------------------------------------------------------------
// The showcase: what Flagsweep is for, playing out against the live instance.
// Skip it with `npm run demo -- --setup-only`.

if (!process.argv.includes('--setup-only')) await showcase();

async function showcase() {
  const dim = (t) => `\x1b[2m${t}\x1b[0m`;
  const red = (t) => `\x1b[31m${t}\x1b[0m`;
  const green = (t) => `\x1b[32m${t}\x1b[0m`;
  const say = (t) => console.log('   ' + t.split('\n').join('\n   '));
  const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
  const { FlagsmithClient } = await dist('flagsmith/client.js');
  const { startGuard } = await dist('guard/server.js');
  const { explain } = await dist('guard/evaluate.js');
  const client = new FlagsmithClient({ apiUrl: API, auth: { kind: 'api-key', key: demo.FLAGSMITH_API_KEY } });
  const projectId = Number(demo.FLAGSMITH_PROJECT_ID);
  const production = (await client.listEnvironments(projectId)).find((e) => e.name === 'Production');
  const feature = (await client.listFeatures(projectId)).find((f) => f.name === 'discount_percent');
  const state = async () => (await client.listAllFeatureStates(production.id))
    .find((s) => s.feature === feature.id && s.identity === null && s.feature_segment === null);
  const valueOf = (s) => {
    const v = s.feature_state_value;
    return v && typeof v === 'object' ? (v.integer_value ?? v.string_value ?? v.boolean_value) : v;
  };
  const restore = async () => {
    const s = await state();
    if (valueOf(s) !== 10 || !s.enabled) await client.updateFeatureState(production.api_key, s.id, { enabled: true, feature_state_value: 10 });
  };

  step(8, 'The bug Flagsweep exists for');
  say(`The pricing service (Python) reads discount_percent with get_integer_value().
The React banner reads it with useNumberFlagValue(). At 10, both work.
For a promotion, someone sets it to 12.5 in the dashboard. Flagsmith has no
decimal type, so it stores the text "12.5": the banner shows 12.5% off, and
the pricing service silently gives no discount at all. No error anywhere.`);

  const port = Number(process.env.GUARD_PORT ?? 8788);
  const target = `http://host.docker.internal:${port}/`;
  step(9, `flagsweep guard is listening for Flagsmith's webhooks (port ${port})`);
  const guard = await startGuard({ roots: [WORKSPACE], client, projectId, port, register: target, revert: true, log: () => {} });
  try {
    await restore();
    const s = await state();
    console.log(`   ${dim('[dashboard]')} discount_percent in Production: 10 → "12.5"`);
    const changedAt = Date.now();
    await client.updateFeatureState(production.api_key, s.id, { enabled: true, feature_state_value: '12.5' });
    const deadline = Date.now() + 90_000;
    const isCatch = (e) => e.action === 'reverted' || e.action === 'flagged';
    while (!guard.events.some(isCatch) && Date.now() < deadline) await sleep(250);
    const caught = guard.events.find(isCatch);
    if (!caught) {
      say(red(`No webhook arrived within 90 s. To see why: node dist/cli.js doctor demo-workspace --webhook-url ${target}`));
    } else {
      say(red(`✗ caught ${((Date.now() - changedAt) / 1000).toFixed(1)} s after the save`));
      say(explain(caught.verdict));
      if (caught.action === 'reverted') say(green(`↺ rolled back automatically: discount_percent in Production is ${valueOf(await state())} again.`));
    }
    await guard.idle();
  } finally {
    await guard.close();
    await restore();
  }

  step(10, 'An AI assistant asks for the same change, over MCP');
  const { createFlagsweepServer } = await dist('mcp/server.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const config = { root: WORKSPACE, roots: [WORKSPACE], apiUrl: API, project: projectId, auth: { kind: 'api-key', key: demo.FLAGSMITH_API_KEY }, staleDays: 0 };
  const server = createFlagsweepServer({ config, readOnly: true });
  const assistant = new Client({ name: 'demo-assistant', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), assistant.connect(clientSide)]);
  console.log(`   ${dim('[assistant]')} plan_value_change: discount_percent → 12.5 in Production`);
  const result = await assistant.callTool({ name: 'plan_value_change', arguments: { flag: 'discount_percent', value: '12.5', environment: 'Production' } });
  say(result.content.map((c) => c.text).join('\n').trim());
  await assistant.close();
  say(green('Refused before anything changed, with values that work instead. Applying any plan needs the person\'s own approval.'));
}

console.log(`
\x1b[1mReady.\x1b[0m Flagsmith dashboard: ${HOST}  (login in ${path.relative(ROOT, ADMIN_FILE)})

Point Flagsweep at it:
  ${process.platform === 'win32'
    ? `Get-Content ${ENV_HINT} | ForEach-Object { $k,$v = $_ -split "=",2; Set-Item "env:$k" $v }`
    : `set -a; . ${ENV_HINT}; set +a`}

Then:
  node dist/cli.js audit demo-workspace --stale-days 0                     # every flag, classified
  node dist/cli.js clean new_checkout demo-workspace --stale-days 0        # remove a stale flag (dry run)
  node dist/cli.js audit demo-workspace --stale-days 0 --format markdown   # the pull request comment
  node dist/cli.js guard demo-workspace --register http://host.docker.internal:8787/ --revert
                                                                           # then change discount_percent to 12.5 in the dashboard
  node dist/cli.js mcp-config demo-workspace --write                       # then run \`claude\` here and ask it to change a flag
`);
