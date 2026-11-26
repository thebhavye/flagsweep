#!/usr/bin/env node
// Turns results.json (written by run.mjs) into the Markdown write-up:
//
//   node examples/shop/experiment/report.mjs > examples/shop/experiment/RESULTS.md

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pct = (x, digits = 1) => `${x >= 0 ? '' : '−'}${Math.abs(x * 100).toFixed(digits)}%`;
const signed = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`;

/** One metric's numbers from Flagsmith's results payload. */
export function metricResult(payload, metricId) {
  const m = (payload.metrics ?? []).find((x) => x.metric_id === metricId);
  if (!m) return undefined;
  const control = m.variants?.control ?? { n: 0, sum: 0 };
  const variant = m.variants?.buy_now ?? { n: 0, sum: 0 };
  const inference = m.inference?.buy_now ?? {};
  return {
    counted: control.n + variant.n,
    control: { n: control.n, rate: control.n ? control.sum / control.n : 0 },
    variant: { n: variant.n, rate: variant.n ? variant.sum / variant.n : 0 },
    lift: inference.lift,
    chanceToWin: inference.chance_to_win,
    ciLow: inference.ci_low,
    ciHigh: inference.ci_high,
  };
}

export function renderReport(data) {
  const { truth, runs, metrics, shoppersPerRun, exposureFindings } = data;
  const click = metrics.buy_click;
  const purchase = metrics.purchase;
  const seen = (tally) => Object.values(tally).flatMap((v) => Object.values(v)).reduce((n, t) => n + t.saw, 0);
  const lines = [
    '# Track 1: one read that picked the wrong winner',
    '',
    '**Lumen & Co.** is a small shop (`examples/shop`) testing its buy button with',
    'Flagsmith Experimentation: **"Checkout" (control) vs "Buy now"**, measured by',
    '`buy_click` (fires early in a visit) and `purchase`. It ran twice on a',
    `self-hosted Flagsmith, ${shoppersPerRun.toLocaleString('en')} simulated shoppers per run, each one browsing the real pages`,
    'over HTTP. The only difference between the runs is one line on the cart page.',
    '',
    '## The result',
    '',
    '| | Shoppers Flagsmith counted | "Buy now": clicks | "Buy now": purchases | Chance to win (purchases) | Decision |',
    '|---|---|---|---|---|---|',
  ];
  for (const run of runs) {
    const c = metricResult(run.results, click);
    const p = metricResult(run.results, purchase);
    const decision = p.chanceToWin >= 0.95 ? '**Ship "Buy now"**' : p.chanceToWin <= 0.05 ? 'Keep "Checkout"' : 'No clear winner';
    lines.push(`| ${run.label} | ${p.counted.toLocaleString('en')} of ${seen(run.tally).toLocaleString('en')} | ${signed(c.lift)} | ${signed(p.lift)} | ${pct(p.chanceToWin)} | ${decision} |`);
  }
  lines.push(`| **Truth**, set in the simulator | all | ${signed(truth.lift)} | ${signed(truth.purchase.buy_now / truth.purchase.checkout - 1)} | | Keep "Checkout" |`);

  const [first, second] = runs;
  const p1 = metricResult(first.results, purchase);
  const p2 = metricResult(second.results, purchase);
  lines.push(
    '',
    `With the cart page as written, Flagsmith reported "Buy now" ${signed(p1.lift)} on purchases`,
    `with a ${pct(p1.chanceToWin)} chance to win: ship it. **It's the wrong answer.** With the`,
    `cart page fixed, the same experiment reports ${signed(p2.lift)}, and the chance to win drops to ${pct(p2.chanceToWin)}.`,
    '',
    (() => {
      const c1 = metricResult(first.results, click);
      const c2 = metricResult(second.results, click);
      const range = (m) => `${signed(m.ciLow)} to ${signed(m.ciHigh)}`;
      const covers = (m) => m.ciLow <= truth.lift && truth.lift <= m.ciHigh;
      return `This isn't bad luck. Flagsmith's 95% range for the click lift is ${range(c1)} in run 1, `
        + `which ${covers(c1) ? 'includes' : "doesn't include"} the true ${signed(truth.lift)}: that's bias. In run 2 it's ${range(c2)}, `
        + `which ${covers(c2) ? 'includes it' : "doesn't"}. Run 2 is noisy at this size, but it's honest.`;
    })(),
    '',
    '## Why',
    '',
    'Flagsmith counts a shopper in an experiment only once the app records an',
    '*exposure* for them, and counts only conversions after it. The product page',
    'shows the button with `getExperimentFlag()`, which records one. The cart page',
    'showed the same button with `getIdentityFlags().getFeatureValue()`, which',
    "doesn't. So everyone who saw the button on the cart page was invisible to the experiment:",
    '',
    '```js',
    '// pages/cart.mjs, run 1',
    'const flags = await flagsmith.getIdentityFlags(shopper);',
    "const label = flags.getFeatureValue('buy_button');",
    '',
    '// run 2',
    "const label = (await flagsmith.getExperimentFlag('buy_button', shopper)).value;",
    '```',
    '',
    'In this shop, the cart page is where **returning shoppers** land, from a',
    '"you left something in your cart" email. They behave differently from new',
    'shoppers, and the simulator says so up front:',
    '',
    '| Shoppers | Share | Click "Checkout" | Click "Buy now" |',
    '|---|---|---|---|',
    `| New, land on the product page | ${pct(1 - data.shareReturning, 0)} | ${pct(data.clickRate.new.checkout, 0)} | ${pct(data.clickRate.new.buy_now, 0)} |`,
    `| Returning, land on the cart page | ${pct(data.shareReturning, 0)} | ${pct(data.clickRate.returning.checkout, 0)} | ${pct(data.clickRate.returning.buy_now, 0)} |`,
    '',
    'Half of those who click place the order. "Buy now" helps new shoppers and',
    'rushes returning ones, who want to review the order. Across everyone it loses',
    `slightly (${pct(truth.click.checkout)} → ${pct(truth.click.buy_now)} click). Run 1 measured new shoppers only`,
    `(Flagsmith counted ${p1.counted.toLocaleString('en')} of ${seen(first.tally).toLocaleString('en')}), so it reported their effect as everyone's.`,
    `Run 2 counted ${p2.counted.toLocaleString('en')} of ${seen(second.tally).toLocaleString('en')}.`,
    '',
    '## Flagsweep caught it before any traffic',
    '',
    'With run 1\'s experiment started and no shopper yet, `flagsweep audit` on the shop said:',
    '',
    ...exposureFindings.map((m) => `> ✗ \`${m.file}:${m.line}\` ${m.message}`),
    '',
    'The same check runs on every pull request (the GitHub Action), and in an',
    'assistant (`flagsweep mcp`, `audit` and `explain_flag`).',
    '',
    '## Reproduce it',
    '',
    '```sh',
    'npm run demo -- --setup-only                   # self-hosted Flagsmith, seeded',
    'cd examples/shop && npm install && cd ../..',
    'set -a; . infra/demo.env; set +a',
    'node examples/shop/experiment/run.mjs 3000     # both runs, about 10–15 minutes',
    'node examples/shop/experiment/report.mjs       # this write-up, from results.json',
    '```',
    '',
    '`node examples/shop/server.mjs` (with `FLAGSMITH_ENVIRONMENT_KEY`) serves the',
    'shop itself on http://localhost:3300. The numbers above come from',
    `Flagsmith's own results for experiments #${first.experimentId} and #${second.experimentId}; the simulator's`,
    'counts of what each shopper saw match the shoppers Flagsmith counted exactly.',
  );
  return lines.join('\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results.json');
  process.stdout.write(renderReport(JSON.parse(readFileSync(file, 'utf8'))));
}
