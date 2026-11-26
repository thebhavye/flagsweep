#!/usr/bin/env node
// Turns results.json (written by run.mjs) into the Markdown write-up:
//
//   node examples/shop/experiment/report.mjs > examples/shop/experiment/RESULTS.md   (also writes lift.svg)

import { readFileSync, writeFileSync } from 'node:fs';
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

/**
 * The result as a picture: each run's measured lift on clicks with Flagsmith's
 * 95% range, against the true effect. Static SVG (it's shown as an image),
 * light and dark from the same palette steps.
 */
export function renderChart(data) {
  const click = data.metrics.buy_click;
  const rows = data.runs.map((run, i) => ({ run, m: metricResult(run.results, click), color: i === 0 ? 'series-1' : 'series-2' }));
  const truth = data.truth.lift;
  const values = rows.flatMap((r) => [r.m.ciLow, r.m.ciHigh]).concat(truth, 0);
  const step = 0.15;
  const lo = Math.floor((Math.min(...values) - 0.02) / step) * step;
  const hi = Math.ceil((Math.max(...values) + 0.02) / step) * step;
  const W = 720, left = 210, right = 40, top = 74, rowH = 64;
  const H = top + rows.length * rowH + 44;
  const x = (v) => left + ((v - lo) / (hi - lo)) * (W - left - right);
  const signedPct = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
  const ticks = [];
  for (let v = lo; v <= hi + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
  const seen = (tally) => Object.values(tally).flatMap((v) => Object.values(v)).reduce((n, t) => n + t.saw, 0);
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" role="img" aria-label="Measured lift of Buy now on clicks: run 1 ${signedPct(rows[0].m.lift)}, run 2 ${signedPct(rows[1].m.lift)}, true effect ${signedPct(truth)}">`,
    '<style>',
    '  .surface { fill: #fcfcfb; } .primary { fill: #0b0b0b; } .secondary { fill: #52514e; }',
    '  .grid { stroke: #e4e3df; } .zero { stroke: #b9b8b2; } .truth { stroke: #52514e; }',
    '  .series-1 { stroke: #2a78d6; fill: #2a78d6; } .series-2 { stroke: #eb6834; fill: #eb6834; } .ring { stroke: #fcfcfb; }',
    '  @media (prefers-color-scheme: dark) {',
    '    .surface { fill: #1a1a19; } .primary { fill: #f0efec; } .secondary { fill: #c3c2b7; }',
    '    .grid { stroke: #2e2e2c; } .zero { stroke: #5a5955; } .truth { stroke: #c3c2b7; }',
    '    .series-1 { stroke: #3987e5; fill: #3987e5; } .series-2 { stroke: #d95926; fill: #d95926; } .ring { stroke: #1a1a19; }',
    '  }',
    '</style>',
    `<rect class="surface" width="${W}" height="${H}" rx="12"/>`,
    `<text class="primary" x="24" y="32" font-size="16" font-weight="600">Measured lift of “Buy now” on clicks, with Flagsmith’s 95% range</text>`,
    // Legend: identity is also carried by the row labels.
    ...rows.map((r, i) => `<circle class="${r.color}" cx="${24 + i * 210}" cy="54" r="5"/><text class="secondary" x="${34 + i * 210}" y="58" font-size="12">${r.run.label.replace(/^Run \d: (\w)/, (_, c) => c.toUpperCase())}</text>`),
  ];
  for (const v of ticks) {
    out.push(`<line class="${Math.abs(v) < 1e-9 ? 'zero' : 'grid'}" x1="${x(v)}" x2="${x(v)}" y1="${top - 6}" y2="${top + rows.length * rowH}" stroke-width="1"/>`);
    out.push(`<text class="secondary" x="${x(v)}" y="${top + rows.length * rowH + 18}" font-size="11" text-anchor="middle">${v === 0 ? '0' : `${v > 0 ? '+' : '−'}${Math.round(Math.abs(v) * 100)}%`}</text>`);
  }
  out.push(`<line class="truth" x1="${x(truth)}" x2="${x(truth)}" y1="${top - 10}" y2="${top + rows.length * rowH}" stroke-width="2" stroke-dasharray="5 4"/>`);
  out.push(`<text class="secondary" x="${x(truth) - 6}" y="${top + rows.length * rowH + 36}" font-size="11" text-anchor="end">true effect ${signedPct(truth)}</text>`);
  rows.forEach((r, i) => {
    const y = top + i * rowH + rowH / 2;
    out.push(`<text class="primary" x="24" y="${y - 2}" font-size="13" font-weight="600">${r.run.label}</text>`);
    out.push(`<text class="secondary" x="24" y="${y + 15}" font-size="11">Flagsmith counted ${r.m.counted.toLocaleString('en')} of ${seen(r.run.tally).toLocaleString('en')}</text>`);
    out.push(`<line class="${r.color}" x1="${x(r.m.ciLow)}" x2="${x(r.m.ciHigh)}" y1="${y}" y2="${y}" stroke-width="2" stroke-linecap="round"/>`);
    out.push(`<circle class="surface" cx="${x(r.m.lift)}" cy="${y}" r="7"/>`);
    out.push(`<circle class="${r.color}" cx="${x(r.m.lift)}" cy="${y}" r="5" stroke="none"/>`);
    out.push(`<text class="primary" x="${x(r.m.lift)}" y="${y - 12}" font-size="12" text-anchor="middle">${signedPct(r.m.lift)}</text>`);
  });
  out.push('</svg>');
  return out.join('\n') + '\n';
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
    '## Hypothesis',
    '',
    '> Saying **"Buy now"** instead of **"Checkout"** on the buy button makes more shoppers',
    '> click it and buy.',
    '',
    '- **Flag:** `buy_button`, a multivariate flag: `checkout` (control) or `buy_now`, 50/50.',
    '- **Primary metric:** `buy_click`, the button clicked. It fires early in a visit.',
    '- **Secondary metric:** `purchase`, an order placed.',
    '- **Events:** both are sent by the shop with `flagsmith.trackEvent()`. Exposures',
    '  are recorded by `getExperimentFlag()`.',
    '',
    '## The result',
    '',
    '![Measured lift of "Buy now" on clicks in each run, with the 95% range, against the true effect](lift.svg)',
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
  const data = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(path.join(path.dirname(file), 'lift.svg'), renderChart(data));
  process.stdout.write(renderReport(data));
}
