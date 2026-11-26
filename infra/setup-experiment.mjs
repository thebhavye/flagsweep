#!/usr/bin/env node
// Set up the demo A/B test on a local Flagsmith, through the Management API:
//
//   checkout_button   multivariate flag: "checkout" (control) vs "buy_now"
//   purchase          metric: share of exposed users who send a "purchase" event
//   experiment        50/50 split in Production, started
//
// Local events are stored in Flagsmith's own Postgres, which needs a
// warehouse connection with config {"source": "flagsmith_database"}.
//
//   set -a; . infra/demo.env; set +a; node infra/setup-experiment.mjs
//
// Safe to re-run. Prints the experiment id and the Production environment key.

const API = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1').replace(/\/+$/, '');
const KEY = process.env.FLAGSMITH_API_KEY;
const PROJECT = Number(process.env.FLAGSMITH_PROJECT_ID);
if (!KEY || !PROJECT) {
  console.error('Set FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID (see infra/demo.env).');
  process.exit(2);
}

async function api(method, path, body) {
  // GETs are retried if a keep-alive connection closes under them; writes aren't.
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await send(method, path, body);
      break;
    } catch (error) {
      if (method !== 'GET' || attempt >= 3) throw error;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

function send(method, path, body) {
  return fetch(API + path, {
    method,
    headers: { Authorization: `Api-Key ${KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const list = async (path) => {
  const body = await api('GET', path);
  return Array.isArray(body) ? body : body.results;
};

const FLAG = 'checkout_button';
const CONTROL = 'checkout';
const VARIANT = 'buy_now';
const EVENT = 'purchase';

const production = (await list(`/environments/?project=${PROJECT}`)).find((e) => e.name === 'Production');
if (!production) throw new Error('No Production environment: run infra/seed-demo.mjs first.');
const env = `/environments/${production.api_key}`;

// 1. Store events in Flagsmith's own database.
if ((await list(`${env}/warehouse-connections/`)).length === 0) {
  await api('POST', `${env}/warehouse-connections/`, {
    warehouse_type: 'postgres',
    name: 'Flagsmith database',
    config: { source: 'flagsmith_database' },
  });
  console.error('  warehouse: Flagsmith database');
}

// 2. The flag, with a keyed variation. A variation without a key records no exposures.
const features = await list(`/projects/${PROJECT}/features/?page_size=100`);
const feature = features.find((f) => f.name === FLAG)
  ?? await api('POST', `/projects/${PROJECT}/features/`, { name: FLAG, default_enabled: true, initial_value: CONTROL });
const options = await list(`/projects/${PROJECT}/features/${feature.id}/mv-options/`);
const option = options.find((o) => o.key === VARIANT)
  ?? await api('POST', `/projects/${PROJECT}/features/${feature.id}/mv-options/`, {
    feature: feature.id, type: 'unicode', string_value: VARIANT, key: VARIANT, default_percentage_allocation: 0,
  });
console.error(`  flag: ${FLAG} (control "${CONTROL}", variant "${VARIANT}")`);

// 3. The metric: did an exposed user purchase?
const metrics = await list(`${env}/experiment-metrics/`);
const metric = metrics.find((m) => m.definition?.event === EVENT)
  ?? await api('POST', `${env}/experiment-metrics/`, {
    name: 'Purchase rate', aggregation: 'occurrence', direction: 'up', definition: { version: 1, event: EVENT },
  });
console.error(`  metric: ${metric.name} (event "${EVENT}")`);

// 4. The experiment, 50/50, then start it.
const experiments = await list(`${env}/experiments/`);
let experiment = experiments.find((e) => (typeof e.feature === 'number' ? e.feature : e.feature.id) === feature.id && e.status !== 'completed');
if (!experiment) {
  experiment = await api('POST', `${env}/experiments/`, {
    feature: feature.id,
    name: 'Checkout button copy',
    hypothesis: 'Saying "Buy now" instead of "Checkout" makes more people complete a purchase.',
    metrics: [{ metric: metric.id, expected_direction: 'increase' }],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: CONTROL },
      multivariate_feature_state_values: [{ multivariate_feature_option: option.id, percentage_allocation: 50 }],
    },
  });
}
if (experiment.status === 'created') experiment = await api('POST', `${env}/experiments/${experiment.id}/start/`);
console.error(`  experiment: "${experiment.name}" is ${experiment.status}`);

console.log(JSON.stringify({ experimentId: experiment.id, environmentKey: production.api_key }));
