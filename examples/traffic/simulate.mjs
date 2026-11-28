#!/usr/bin/env node
// Simulated shoppers for the demo experiment, sent through the official
// Flagsmith Node SDK so exposures and conversions travel the same path a
// real app's would: getExperimentFlag() enrols the user and records the
// exposure; trackEvent('purchase') records the conversion.
//
//   node simulate.mjs <environment key> [users]
//
// Purchase rates are set here, so the "right answer" is known in advance:
// the point is to check that Flagsmith's stats and Flagsweep get it right.
// Each shopper's choice is derived from their number, so re-running sends the
// same traffic (Flagsmith also dedupes exposures per identity).

import { Flagsmith } from '@flagsmith/nodejs';

const environmentKey = process.argv[2];
const users = Number(process.argv[3] ?? 4000);
const host = (process.env.FLAGSMITH_HOST ?? 'http://localhost:8000').replace(/\/+$/, '');
if (!environmentKey) {
  console.error('usage: node simulate.mjs <environment key> [users]');
  process.exit(2);
}

/** Chance that a shopper who saw each button goes on to buy. */
const PURCHASE_RATE = { checkout: 0.10, buy_now: 0.135 };

const flagsmith = new Flagsmith({
  environmentKey,
  apiUrl: `${host}/api/v1/`,
  enableEvents: true,
  // A self-hosted instance with the Flagsmith database as warehouse receives events itself.
  // A batch of thousands of shoppers: give each events post more than the
  // default few seconds, so a busy local Docker doesn't make it retry.
  eventProcessorConfig: { eventsApiUrl: `${host}/api/`, requestTimeoutMs: 15_000 },
});

// One draw per shopper, derived from their number (a Mulberry32 step), so a
// shopper makes the same choice on every run whatever order requests finish in.
const randomFor = (i) => {
  let t = (Math.imul(i + 1, 0x6d2b79f5) ^ 0x5eed) | 0;
  t = Math.imul(t ^ (t >>> 15), 1 | t);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const seen = { checkout: 0, buy_now: 0 };
const bought = { checkout: 0, buy_now: 0 };
let notEnrolled = 0;

async function shopper(i) {
  const identifier = `shopper_${i}`;
  const flag = await flagsmith.getExperimentFlag('checkout_button', identifier);
  const label = flag.value;
  if (!(label in PURCHASE_RATE) || !flag.experiment?.inExperiment) {
    notEnrolled++;
    return;
  }
  seen[label]++;
  if (randomFor(i) < PURCHASE_RATE[label]) {
    bought[label]++;
    flagsmith.trackEvent('purchase', { identifier, value: 1 });
  }
}

const CONCURRENCY = 50;
for (let start = 0; start < users; start += CONCURRENCY) {
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, users - start) }, (_, k) => shopper(start + k)));
  if ((start / CONCURRENCY) % 10 === 0) process.stderr.write(`\r  ${Math.min(start + CONCURRENCY, users)}/${users} shoppers`);
}
process.stderr.write('\n');

// Send whatever is still buffered before exiting.
await flagsmith.close();

for (const label of Object.keys(seen)) {
  const rate = seen[label] ? ((bought[label] / seen[label]) * 100).toFixed(1) : '-';
  console.log(`  ${label.padEnd(9)} saw ${String(seen[label]).padStart(5)}  bought ${String(bought[label]).padStart(4)}  (${rate}%)`);
}
if (notEnrolled) console.log(`  ${notEnrolled} shoppers were not enrolled`);
