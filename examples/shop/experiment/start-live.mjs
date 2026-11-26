#!/usr/bin/env node
// Starts the real-visitor experiment on the shop through Flagsweep's own
// experiment planner: the same checks `plan_experiment` runs for an AI
// assistant (exposures recorded on every page that shows the button, each
// variant handled, each metric event sent) before anything is created.
//
//   set -a; . infra/demo.env; set +a
//   node examples/shop/experiment/start-live.mjs
//
// Any experiment still open on buy_button is completed first ("control").

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOP = path.resolve(HERE, '..');
const ROOT = path.resolve(SHOP, '..', '..');
const dist = (p) => import(new URL(`file:///${path.join(ROOT, 'dist', p).replace(/\\/g, '/')}`).href);
const { FlagsmithClient } = await dist('flagsmith/client.js');
const { planExperiment, applyExperiment, renderExperimentPlan } = await dist('experiment/plan.js');
const { scanAll } = await dist('scan/index.js');

const projectId = Number(process.env.FLAGSMITH_PROJECT_ID);
const client = new FlagsmithClient({ apiUrl: process.env.FLAGSMITH_API_URL, auth: { kind: 'api-key', key: process.env.FLAGSMITH_API_KEY } });
const request = {
  flag: 'buy_button',
  control: 'checkout',
  variants: ['buy_now'],
  metrics: [{ event: 'buy_click', name: 'Clicked the buy button' }, { event: 'purchase', name: 'Purchase rate' }],
  environment: 'Production',
  name: 'Buy button copy: real visitors',
  hypothesis: 'Saying "Buy now" instead of "Checkout" makes more visitors click it and buy.',
};

// Close any experiment left open on the flag (Flagsmith allows one at a time).
const production = (await client.listEnvironments(projectId)).find((e) => e.name === 'Production');
const feature = (await client.listFeatures(projectId)).find((f) => f.name === request.flag);
for (const old of await client.listExperiments(production.api_key)) {
  const id = typeof old.feature === 'number' ? old.feature : old.feature?.id;
  if (feature && id === feature.id && old.status !== 'completed') {
    console.log(`Completing the open experiment "${old.name}" first.`);
    if (old.status === 'created') await client.startExperiment(production.api_key, old.id);
    await client.request('POST', `/environments/${production.api_key}/experiments/${old.id}/complete/`, { rollout_decision: 'control' });
  }
}

const plan = await planExperiment(request, { client, projectId, scan: scanAll([SHOP]), roots: [SHOP] });
if ('error' in plan) throw new Error(plan.error);
console.log(renderExperimentPlan(plan));
if (plan.problems.length > 0) {
  console.log('\nNot started.');
  process.exit(1);
}
const experiment = await applyExperiment(plan, client, projectId);
console.log(`\nStarted experiment #${experiment.id} "${experiment.name}" (${experiment.status}).`);
