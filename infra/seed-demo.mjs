#!/usr/bin/env node
// Create a "Demo Shop" organisation and project on a local Flagsmith, with
// flags matching examples/demo-shop. Safe to re-run: it reuses what exists.
//
//   FLAGSMITH_TOKEN=<user token> node infra/seed-demo.mjs
//
// Needs a user token: master API keys can't create organisations or
// projects. The free plan allows one project per organisation, so the demo
// gets its own organisation. Writes infra/demo.env (git-ignored) with the
// API URL, project id and a master API key for that organisation.

const API = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1').replace(/\/+$/, '');
const TOKEN = process.env.FLAGSMITH_TOKEN;
if (!TOKEN) {
  console.error('Set FLAGSMITH_TOKEN (a user token).');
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
    headers: { Authorization: `Token ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const list = async (path) => {
  const body = await api('GET', path);
  return Array.isArray(body) ? body : body.results;
};

const ORGANISATION = 'Demo Shop';
const PROJECT = 'Demo Shop';
const ENVIRONMENTS = ['Development', 'Production'];

// name → per-environment { enabled, value }; one entry = same everywhere.
const FLAGS = {
  new_checkout: { all: { enabled: true } },
  promo_strip: { all: { enabled: true, value: 'Sale!' } },
  search_v2: { all: { enabled: true } },
  max_items: { all: { enabled: true, value: 25 } },
  // Still being rolled out: on in Development only.
  dark_mode: { Development: { enabled: true }, Production: { enabled: false } },
  // Defined but read nowhere in the demo app.
  holiday_banner: { all: { enabled: false } },
  // Read by the Python pricing service through OpenFeature.
  free_shipping: { all: { enabled: true } },
  // Read with get_integer_value(). Fine at 10; the guard demo changes it to
  // 12.5, which Flagsmith stores as a string, so every read falls back to 0.
  discount_percent: { all: { enabled: true, value: 10 } },
  // The service compares with "Express"; Flagsmith serves "express".
  shipping_tier: { Development: { enabled: true, value: 'express' }, Production: { enabled: true, value: 'standard' } },
};

const organisation = (await list('/organisations/')).find((o) => o.name === ORGANISATION)
  ?? await api('POST', '/organisations/', { name: ORGANISATION });
const project = (await list('/projects/')).find((p) => p.name === PROJECT && p.organisation === organisation.id)
  ?? await api('POST', '/projects/', { name: PROJECT, organisation: organisation.id });

const existingEnvs = await list(`/environments/?project=${project.id}`);
const environments = [];
for (const name of ENVIRONMENTS) {
  environments.push(existingEnvs.find((e) => e.name === name) ?? await api('POST', '/environments/', { name, project: project.id }));
}

const existingFeatures = await list(`/projects/${project.id}/features/?page_size=100`);
for (const [name, spec] of Object.entries(FLAGS)) {
  let feature = existingFeatures.find((f) => f.name === name)
    ?? await api('POST', `/projects/${project.id}/features/`, { name, default_enabled: false });
  // An earlier demo run may have archived it.
  if (feature.is_archived) feature = await api('PATCH', `/projects/${project.id}/features/${feature.id}/`, { is_archived: false });
  for (const environment of environments) {
    const want = spec.all ?? spec[environment.name];
    const [state] = await list(`/environments/${environment.api_key}/featurestates/?feature=${feature.id}`);
    const value = want.value === undefined ? null : want.value;
    await api('PATCH', `/environments/${environment.api_key}/featurestates/${state.id}/`, {
      enabled: want.enabled,
      feature_state_value: value,
    });
  }
  console.error(`  ${name}`);
}

// A master API key for Flagsweep, written to a git-ignored file and never printed.
// An existing file is reused only if its key still works against this instance.
const envFile = process.env.FLAGSWEEP_DEMO_ENV ? new URL(`file:///${process.env.FLAGSWEEP_DEMO_ENV.replace(/\\/g, '/')}`) : new URL('./demo.env', import.meta.url);
const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
const savedKeyWorks = async () => {
  if (!existsSync(envFile)) return false;
  const saved = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  if (saved.FLAGSMITH_API_URL !== API || Number(saved.FLAGSMITH_PROJECT_ID) !== project.id) return false;
  const response = await fetch(`${API}/projects/${project.id}/`, { headers: { Authorization: `Api-Key ${saved.FLAGSMITH_API_KEY}` } });
  return response.ok;
};
if (!(await savedKeyWorks())) {
  const { key } = await api('POST', `/organisations/${organisation.id}/master-api-keys/`, { name: 'flagsweep-demo', is_admin: true });
  writeFileSync(envFile, `FLAGSMITH_API_URL=${API}
FLAGSMITH_PROJECT_ID=${project.id}
FLAGSMITH_API_KEY=${key}
`, { mode: 0o600 });
}

console.error(`Seeded project "${PROJECT}" (id ${project.id}) with ${Object.keys(FLAGS).length} flags in ${ENVIRONMENTS.join(', ')}.`);
const { fileURLToPath } = await import('node:url');
const { relative } = await import('node:path');
console.error(`Credentials for Flagsweep are in ${relative(process.cwd(), fileURLToPath(envFile))}`);
