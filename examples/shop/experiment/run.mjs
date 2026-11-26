#!/usr/bin/env node
// The Track 1 experiment, end to end, on a self-hosted Flagsmith:
//
//   1. sets up the `buy_button` flag ("checkout" vs "buy_now") and two metrics
//   2. run 1: the shop as written. Flagsweep reports that the cart page
//      shows the button without recording an exposure; we run it anyway.
//   3. run 2: the same shop with that one read fixed
//   4. each run is its own Flagsmith experiment, with the same shoppers'
//      behaviour; we compare what each reports with the known truth
//
//   set -a; . infra/demo.env; set +a          # FLAGSMITH_API_URL, _API_KEY, _PROJECT_ID
//   node examples/shop/experiment/run.mjs [shoppers per run]
//
// Results are written to examples/shop/experiment/results.json.

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLICK_RATE, SHARE_RETURNING, sendShoppers, truth } from './shoppers.mjs';
import { renderChart, renderReport } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOP = path.resolve(HERE, '..');
const ROOT = path.resolve(SHOP, '..', '..');
const API = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1').replace(/\/+$/, '');
const HOST = API.replace(/\/api\/v1$/, '');
const KEY = process.env.FLAGSMITH_API_KEY;
const PROJECT = Number(process.env.FLAGSMITH_PROJECT_ID);
const SHOPPERS = Number(process.argv[2] ?? 3000);
const PORT = Number(process.env.SHOP_PORT ?? 3300);
if (!KEY || !PROJECT) {
  console.error('Set FLAGSMITH_API_URL, FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID (see infra/demo.env).');
  process.exit(2);
}

const FLAG = 'buy_button';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bold = (t) => `\x1b[1m${t}\x1b[0m`;
const dim = (t) => `\x1b[2m${t}\x1b[0m`;
const pct = (x, digits = 1) => `${(x * 100).toFixed(digits)}%`;

async function api(method, route, body) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(API + route, {
        method,
        headers: { Authorization: `Api-Key ${KEY}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) throw Object.assign(new Error(`${method} ${route}: ${response.status} ${text}`), { status: response.status });
      return text ? JSON.parse(text) : undefined;
    } catch (error) {
      // Flagsmith closes idle keep-alive connections after ~2 s, and a request
      // can land on one as it closes. GETs are retried; a write once, only for
      // that error: it never reached the server, and Flagsmith refuses a second
      // experiment on the flag anyway.
      const closedUnderUs = error.cause?.code === 'UND_ERR_SOCKET';
      if (error.status || attempt >= 3 || (method !== 'GET' && (!closedUnderUs || attempt >= 1))) throw error;
      await sleep(300 * (attempt + 1));
    }
  }
}
const list = async (route) => {
  const body = await api('GET', route);
  return Array.isArray(body) ? body : body.results;
};

// ---- setup --------------------------------------------------------------------

const production = (await list(`/environments/?project=${PROJECT}`)).find((e) => e.name === 'Production');
if (!production) throw new Error('No Production environment: run `npm run demo -- --setup-only` first.');
const env = `/environments/${production.api_key}`;

if ((await list(`${env}/warehouse-connections/`)).length === 0) {
  await api('POST', `${env}/warehouse-connections/`, { warehouse_type: 'postgres', name: 'Flagsmith database', config: { source: 'flagsmith_database' } });
}
const feature = (await list(`/projects/${PROJECT}/features/?page_size=100`)).find((f) => f.name === FLAG)
  ?? await api('POST', `/projects/${PROJECT}/features/`, { name: FLAG, default_enabled: true, initial_value: 'checkout', description: 'The buy button copy: "checkout" (control) or "buy_now".' });
const option = (await list(`/projects/${PROJECT}/features/${feature.id}/mv-options/`)).find((o) => o.key === 'buy_now')
  ?? await api('POST', `/projects/${PROJECT}/features/${feature.id}/mv-options/`, { feature: feature.id, type: 'unicode', string_value: 'buy_now', key: 'buy_now', default_percentage_allocation: 0 });
const metrics = await list(`${env}/experiment-metrics/`);
const metric = async (event, name) => metrics.find((m) => m.definition?.event === event)
  ?? await api('POST', `${env}/experiment-metrics/`, { name, aggregation: 'occurrence', direction: 'up', definition: { version: 1, event } });
const clickMetric = await metric('buy_click', 'Clicked the buy button');
const purchaseMetric = await metric('purchase', 'Purchase rate');

// One experiment per feature at a time: finish any left over from an earlier run.
for (const old of await list(`${env}/experiments/`)) {
  const id = typeof old.feature === 'number' ? old.feature : old.feature?.id;
  if (id === feature.id && old.status !== 'completed') {
    if (old.status === 'created') await api('POST', `${env}/experiments/${old.id}/start/`);
    await api('POST', `${env}/experiments/${old.id}/complete/`, { rollout_decision: 'control' });
  }
}

// ---- the app --------------------------------------------------------------------

function startShop(dir) {
  const child = spawn(process.execPath, [path.join(dir, 'server.mjs')], {
    env: { ...process.env, PORT: String(PORT), FLAGSMITH_ENVIRONMENT_KEY: production.api_key, FLAGSMITH_HOST: HOST, SHOP_ALLOW_SIMULATOR: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('http://localhost')) resolve(child); });
    child.on('exit', (code) => reject(new Error(`The shop exited (${code}).`)));
  });
}
const stopShop = (child) => new Promise((resolve) => {
  child.removeAllListeners('exit');
  child.on('exit', resolve);
  child.kill();
});

// ---- one run -------------------------------------------------------------------

async function run(name, dir, { afterStart } = {}) {
  console.log(`\n${bold(name)}`);
  const experiment = await api('POST', `${env}/experiments/`, {
    feature: feature.id,
    name: `Buy button copy: ${name}`,
    hypothesis: 'Saying "Buy now" instead of "Checkout" makes more shoppers click it and buy.',
    metrics: [{ metric: clickMetric.id, expected_direction: 'increase' }, { metric: purchaseMetric.id, expected_direction: 'increase' }],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'checkout' },
      multivariate_feature_state_values: [{ multivariate_feature_option: option.id, percentage_allocation: 50 }],
    },
  });
  await api('POST', `${env}/experiments/${experiment.id}/start/`);
  console.log(dim(`   Flagsmith experiment #${experiment.id} started; the shop is on http://localhost:${PORT}`));
  await afterStart?.();

  const shop = await startShop(dir);
  let tally;
  try {
    tally = await sendShoppers(`http://localhost:${PORT}`, SHOPPERS, {
      onProgress: (done, total) => process.stdout.write(`\r   ${done}/${total} shoppers`),
    });
    process.stdout.write('\n');
    await fetch(`http://localhost:${PORT}/__flush`, { method: 'POST' });
  } finally {
    await stopShop(shop);
  }
  await sleep(5000); // the last events land inside the experiment's window
  await api('POST', `${env}/experiments/${experiment.id}/complete/`, { rollout_decision: 'control' });
  await api('POST', `${env}/experiments/${experiment.id}/results/refresh/`).catch(() => {});
  let results;
  for (let i = 0; i < 80 && !results; i++) {
    results = (await api('GET', `${env}/experiments/${experiment.id}/results/`))?.results?.payload;
    if (!results) await sleep(3000);
  }
  if (!results) throw new Error(`Flagsmith didn't compute results for experiment #${experiment.id}.`);
  return { experimentId: experiment.id, tally, results };
}

// ---- go ----------------------------------------------------------------------------

const truthNow = truth();
console.log(bold('Truth, set in the simulator before anything runs'));
console.log(`   across all shoppers, "Buy now" changes clicks ${pct(truthNow.click.checkout)} → ${pct(truthNow.click.buy_now)} (${truthNow.lift >= 0 ? '+' : ''}${pct(truthNow.lift)})`);

// Run 1 uses the cart page as it was before Flagsweep caught it
// (experiment/before/cart.mjs.txt); run 2 uses the shop as it is now.
const before = mkdtempSync(path.join(tmpdir(), 'lumen-shop-before-'));
cpSync(SHOP, before, { recursive: true, filter: (src) => !src.includes(`${path.sep}experiment${path.sep}`) });
cpSync(path.join(HERE, 'before', 'cart.mjs.txt'), path.join(before, 'pages', 'cart.mjs'));

// Flagsweep, with the experiment running: does it see the problem before any traffic?
let exposureFindings = [];
function auditShop() {
  console.log(`   ${bold('flagsweep audit')} on the shop:`);
  const audit = spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli.js'), 'audit', before, '--format', 'json'], { env: process.env, encoding: 'utf8' });
  const report = JSON.parse(audit.stdout).flags.find((f) => f.flag === FLAG);
  exposureFindings = (report?.mismatches ?? []).filter((m) => m.kind === 'exposure');
  for (const m of exposureFindings) console.log(`   ✗ ${m.file}:${m.line}  ${m.message}`);
  if (exposureFindings.length === 0) console.log('   no exposure problems found');
  console.log(dim('   Running it anyway, to measure what that costs.'));
}

const runs = [];
try {
  runs.push({ name: 'run 1, the shop as written', label: 'Run 1: cart page as written', ...(await run('Run 1: the shop as written', before, { afterStart: auditShop })) });
} finally {
  rmSync(before, { recursive: true, force: true });
}

console.log(`\n${bold('The fix')} ${dim('pages/cart.mjs')}`);
console.log("   - const flags = await flagsmith.getIdentityFlags(shopper);\n   - const label = flags.getFeatureValue('buy_button');\n   + const label = (await flagsmith.getExperimentFlag('buy_button', shopper)).value;");
runs.push({ name: 'run 2, the cart page fixed', label: 'Run 2: cart page fixed', ...(await run('Run 2: the cart page fixed', SHOP)) });

// ---- compare --------------------------------------------------------------------------

const data = {
  shoppersPerRun: SHOPPERS,
  truth: truthNow,
  shareReturning: SHARE_RETURNING,
  clickRate: CLICK_RATE,
  metrics: { buy_click: clickMetric.id, purchase: purchaseMetric.id },
  exposureFindings,
  runs,
};
const OUT = process.env.RESULTS_DIR ?? HERE; // set it for a trial run, to keep the published results
writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(data, null, 2) + '\n');
writeFileSync(path.join(OUT, 'RESULTS.md'), renderReport(data));
writeFileSync(path.join(OUT, 'lift.svg'), renderChart(data));
console.log(`\n${bold('What each experiment reported')} ${dim('(full results in examples/shop/experiment/results.json)')}`);
for (const r of runs) {
  console.log(`\n   ${r.name} (experiment #${r.experimentId})`);
  for (const [segment, variants] of Object.entries(r.tally)) {
    for (const [variant, t] of Object.entries(variants)) console.log(dim(`     ${segment.padEnd(9)} ${variant.padEnd(8)} saw ${String(t.saw).padStart(5)}, clicked ${String(t.clicked).padStart(4)}, bought ${String(t.bought).padStart(4)}`));
  }
  console.log('     Flagsmith:', JSON.stringify(summarise(r.results)));
}

function summarise(payload) {
  return (payload.metrics ?? []).map((m) => ({
    metric: m.name ?? m.metric_name ?? m.event ?? m.metric,
    variants: Object.fromEntries(Object.entries(m.inference ?? {}).filter(([, s]) => s).map(([v, s]) => [v, { chance_to_win: s.chance_to_win, lift: s.lift }])),
  }));
}
