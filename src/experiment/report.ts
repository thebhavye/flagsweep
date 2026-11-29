// One page that explains an experiment: what it tested, how users were split,
// whether the measurement can be trusted, what the numbers say, and what to do.
// Everything comes from Flagsmith's own experiment, results and metrics, plus
// the code (does every read that shows a variant record an exposure?).

import { decideWinner, CONTROL, type ExperimentVerdict } from '../analyze/experiment.js';
import { unexposedReads } from '../analyze/exposure.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Experiment, ExperimentResults, MultivariateOption } from '../flagsmith/types.js';
import type { ScanResult } from '../scan/types.js';

export interface ExperimentReport {
  flag: string;
  environment: Environment;
  experiment: Experiment;
  split: { variant: string; value: unknown; percent: number }[];
  rolloutPercent: number | null;
  metrics: {
    id: number;
    name: string;
    rows: { variant: string; users: number; conversions: number; rate: number | null; lift: number | null; ciLow: number | null; ciHigh: number | null; chanceToWin: number | null }[];
  }[];
  srm: number | null;
  asOf: string | null;
  refreshNote?: string;
  unexposed: string[];
  /** SDK setup that stops events reaching Flagsmith, as `file:line message`. */
  setup: string[];
  verdict: ExperimentVerdict;
}

const featureOf = (e: { feature: number | { id: number } }) => (typeof e.feature === 'number' ? e.feature : e.feature.id);
const valueOf = (o: MultivariateOption) => o.string_value ?? o.integer_value ?? o.boolean_value;

export async function buildReport(
  request: { flag: string; environment: string; experimentId?: number; threshold?: number; refresh?: { timeoutMs: number; pollMs?: number } },
  context: { client: FlagsmithClient; projectId: number; scan: ScanResult },
): Promise<ExperimentReport | { error: string }> {
  const { client, projectId, scan } = context;
  const environment = (await client.listEnvironments(projectId)).find((e) => e.name.toLowerCase() === request.environment.toLowerCase());
  if (!environment) return { error: `No environment "${request.environment}".` };
  const feature = (await client.listFeatures(projectId)).find((f) => f.name === request.flag);
  if (!feature) return { error: `No flag named "${request.flag}".` };
  const all = (await client.listExperiments(environment.api_key)).filter((e) => featureOf(e) === feature.id);
  // The one asked for; else the running one; else the most recent.
  const pick = request.experimentId !== undefined
    ? all.find((e) => e.id === request.experimentId)
    : all.find((e) => e.status === 'running') ?? [...all].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (!pick) return { error: request.experimentId !== undefined ? `No experiment ${request.experimentId} on "${request.flag}" in ${environment.name}.` : `No experiment on "${request.flag}" in ${environment.name}.` };
  const experiment = await client.getExperiment(environment.api_key, pick.id).catch(() => pick);

  const options = await client.listMultivariateOptions(projectId, feature.id);
  const rollout = experiment.experiment_rollout ?? null;
  const split: ExperimentReport['split'] = [];
  if (rollout) {
    const variants = rollout.multivariate_feature_state_values.map((v) => {
      const option = options.find((o) => o.id === v.multivariate_feature_option);
      return { variant: option?.key ?? `option ${v.multivariate_feature_option}`, value: option ? valueOf(option) : undefined, percent: v.percentage_allocation };
    });
    split.push({ variant: CONTROL, value: undefined, percent: Math.max(0, 100 - variants.reduce((s, v) => s + v.percent, 0)) }, ...variants);
  }

  let results: ExperimentResults | null = await client.getExperimentResults(environment.api_key, experiment.id).catch(() => null);
  let refreshNote: string | undefined;
  if (request.refresh && experiment.status === 'running') {
    // Recalculate, then wait for results newer than the request.
    const before = results?.as_of ?? '';
    try {
      await client.refreshExperimentResults(environment.api_key, experiment.id);
      const deadline = Date.now() + request.refresh.timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, request.refresh!.pollMs ?? 3000));
        const next = await client.getExperimentResults(environment.api_key, experiment.id).catch(() => null);
        if (next?.as_of && next.as_of > before) {
          results = next;
          break;
        }
      }
      if ((results?.as_of ?? '') <= before) refreshNote = 'Asked Flagsmith to recalculate, but new results took too long; these are the previous ones.';
    } catch (error) {
      refreshNote = /429/.test(String(error)) ? 'Flagsmith recalculated less than 5 minutes ago; these are those results.' : `Couldn't refresh: ${(error as Error).message}`;
    }
  }
  const payload = results?.payload ?? null;
  const names = new Map((await client.listExperimentMetrics(environment.api_key).catch(() => [])).map((m) => [m.id, m.name]));
  const metrics = (payload?.metrics ?? []).map((m) => {
    const order = [CONTROL, ...Object.keys(m.variants).filter((k) => k !== CONTROL).sort()];
    return {
      id: m.metric_id,
      name: names.get(m.metric_id) ?? `metric ${m.metric_id}`,
      rows: order.filter((k) => m.variants[k]).map((variant) => {
        const stats = m.variants[variant]!;
        const inference = variant === CONTROL ? null : m.inference[variant] ?? null;
        return {
          variant, users: stats.n, conversions: stats.sum, rate: stats.n ? stats.sum / stats.n : null,
          lift: inference?.lift ?? null, ciLow: inference?.ci_low ?? null, ciHigh: inference?.ci_high ?? null, chanceToWin: inference?.chance_to_win ?? null,
        };
      }),
    };
  });

  const references = scan.references.filter((r) => r.flag === request.flag);
  const unexposed = unexposedReads(references, { wrappers: scan.wrappers ?? [], exposureHook: Boolean(scan.exposureHook) })
    .map((r) => `${r.file}:${r.line} ${r.method}()`);

  return {
    flag: request.flag, environment, experiment, split, rolloutPercent: rollout?.rollout_percentage ?? null, metrics,
    srm: payload?.srm_p_value ?? null, asOf: results?.as_of ?? null, refreshNote, unexposed,
    setup: (scan.setup ?? []).map((s) => `${s.file}:${s.line} ${s.message}`),
    verdict: decideWinner(payload, { threshold: request.threshold }),
  };
}

const pct = (x: number | null, digits = 1) => (x === null ? '–' : `${(x * 100).toFixed(digits)}%`);
const signed = (x: number | null) => (x === null ? '–' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`);
const day = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : '–');

/** The report as Markdown: readable in a terminal, a PR, or the GitHub UI. */
export function renderReport(report: ExperimentReport, threshold = 0.95): string {
  const { experiment: x, verdict } = report;
  const lines: string[] = [];
  lines.push(`# ${x.name}`, '');
  lines.push(`Flag \`${report.flag}\` in ${report.environment.name} · ${x.status} · started ${day(x.started_at)}${x.ended_at ? ` · ended ${day(x.ended_at)}` : ''}`, '');
  lines.push(`**Hypothesis.** ${x.hypothesis?.trim() || '(none written: add one before deciding anything)'}`, '');

  lines.push('## Setup', '');
  if (report.split.length > 0) {
    lines.push(`${report.rolloutPercent ?? 100}% of users are in the experiment, split:`, '');
    for (const s of report.split) lines.push(`- \`${s.variant}\`${s.value !== undefined ? ` (${JSON.stringify(s.value)})` : ''}: ${s.percent}%`);
  } else lines.push('The experiment no longer has a rollout (completed, or its override was removed).');
  lines.push('');

  lines.push('## Can the numbers be trusted?', '');
  const srm = report.srm ?? ownSrm(report);
  const own = report.srm === null && srm !== null ? "; Flagsweep's own check, as Flagsmith hasn't computed one yet" : '';
  lines.push(srm === null
    ? `- Sample ratio: too few users to check yet${usersSoFar(report)}; it's checked once each variant expects about ${MIN_EXPECTED}.`
    : srm < 0.001
      ? `- ✗ Sample ratio mismatch (p = ${srm.toExponential(2)}${own}): users didn't land in the split configured. Find out why before reading the results; a read that records no exposure is the usual cause.`
      : `- ✓ Sample ratio: users split as configured (p = ${srm.toFixed(3)}${own}).`);
  lines.push(report.unexposed.length === 0
    ? '- ✓ Every read in the code that shows a variant records an exposure.'
    : `- ✗ ${report.unexposed.join(', ')} show the variant without recording an exposure: users who see it there aren't counted.`);
  for (const s of report.setup ?? []) lines.push(`- ✗ ${s}`);
  const wiring = wiringProblems(report);
  for (const w of wiring) lines.push(`- ✗ ${w}`);
  lines.push('');

  lines.push('## Results', '');
  if (report.metrics.length === 0) lines.push('No results computed yet. Refresh them in Flagsmith, at most every 5 minutes.', '');
  for (const m of report.metrics) {
    lines.push(`**${m.name}**`, '');
    lines.push('| Variant | Users | Conversions | Rate | Lift vs control | 95% interval | Chance to beat control |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const r of m.rows) {
      lines.push(`| \`${r.variant}\` | ${r.users} | ${r.conversions} | ${pct(r.rate)} | ${r.variant === CONTROL ? 'baseline' : signed(r.lift)} | ${r.ciLow === null ? '–' : `${signed(r.ciLow)} to ${signed(r.ciHigh)}`} | ${r.variant === CONTROL ? '–' : pct(r.chanceToWin)} |`);
    }
    if (m.rows.some((r) => r.variant !== CONTROL && r.lift === null)) lines.push('', 'Lift and the interval stay blank until Flagsmith has enough users in each variant to estimate them.');
    lines.push('');
  }
  if (report.asOf) lines.push(`Results as of ${day(report.asOf)}.${report.refreshNote ? ` ${report.refreshNote}` : ''}`, '');

  lines.push('## Decision', '');
  const trusted = report.unexposed.length === 0 && (report.setup ?? []).length === 0 && wiring.length === 0;
  const zero = crossesZero(report);
  if (verdict.kind === 'untrustworthy') lines.push(`**No decision.** ${capital(verdict.reason)}.`);
  else if (verdict.kind === 'winner') {
    lines.push(verdict.variant === CONTROL
      ? `**Keep the control.** Every variant has at most a ${pct(1 - threshold, 0)} chance to beat it.`
      : `**\`${verdict.variant}\` wins**: a ${pct(verdict.chanceToWin)} chance to beat control${verdict.lift !== null ? `, ${signed(verdict.lift)} on ${report.metrics.find((m) => m.id === verdict.metricId)?.name ?? 'the metric'}` : ''}.`);
    if (zero) lines.push('', zero);
    lines.push('', trusted
      ? `Next: \`flagsweep ship ${report.flag} --env "${report.environment.name}"\` gives everyone the winner and checks real evaluations. It asks first.`
      : 'Fix the problems above first: the users they leave out could change the result.');
  } else {
    lines.push(`**Not decided yet**: ${verdict.reason}.`, '', `A variant needs a ${pct(threshold, 0)} chance to beat control (or control needs every variant at ${pct(1 - threshold, 0)} or below). Keep it running, or stop it without a winner.`);
    if (zero) lines.push('', zero);
    const needed = usersNeeded(report);
    if (needed) lines.push('', needed);
  }
  return lines.join('\n') + '\n';
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Expected users per variant before a sample-ratio check means anything. */
const MIN_EXPECTED = 20;

const usersSoFar = (report: ExperimentReport) => {
  const rows = report.metrics[0]?.rows ?? [];
  return rows.length ? ` (${rows.map((r) => `${r.users} in \`${r.variant}\``).join(', ')})` : '';
};

/** Chi-square sample-ratio p-value from the configured split and the users counted, or null with too few users. */
export function ownSrm(report: Pick<ExperimentReport, 'split' | 'metrics'>): number | null {
  const rows = report.metrics[0]?.rows ?? [];
  const total = rows.reduce((s, r) => s + r.users, 0);
  const cells = report.split.map((s) => ({ expected: (total * s.percent) / 100, seen: rows.find((r) => r.variant === s.variant)?.users ?? 0 }))
    .filter((c) => c.expected > 0);
  if (cells.length < 2 || cells.some((c) => c.expected < MIN_EXPECTED)) return null;
  const x = cells.reduce((s, c) => s + (c.seen - c.expected) ** 2 / c.expected, 0);
  const k = cells.length - 1;
  if (k === 1) return erfc(Math.sqrt(x / 2));
  // Wilson-Hilferty: chi-square with k degrees of freedom to a normal.
  const z = (Math.cbrt(x / k) - (1 - 2 / (9 * k))) / Math.sqrt(2 / (9 * k));
  return 0.5 * erfc(z / Math.SQRT2);
}

/** How many users each variant needs to tell control from the best variant at the rates so far (95% confidence, 80% power). */
export function usersNeeded(report: Pick<ExperimentReport, 'metrics'>): string | null {
  const rows = report.metrics[0]?.rows ?? [];
  const control = rows.find((r) => r.variant === CONTROL);
  const best = rows.filter((r) => r.variant !== CONTROL && r.rate !== null).sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0))[0];
  if (!control || !best) return null;
  const have = Math.min(control.users, best.users);
  const p1 = control.rate, p2 = best.rate;
  if (have < 30 || p1 === null || p2 === null || p1 <= 0 || p1 >= 1 || p2 <= 0 || p2 >= 1 || p1 === p2) {
    const total = rows.reduce((s, r) => s + r.users, 0);
    return `With ${total} user${total === 1 ? '' : 's'} so far, there's too little to estimate how many it needs: look again once each variant has a few dozen.`;
  }
  const n = Math.ceil(((1.96 + 0.8416) ** 2 * (p1 * (1 - p1) + p2 * (1 - p2))) / (p2 - p1) ** 2);
  return n <= have
    ? null
    : `At the rates so far (${pct(p1)} vs ${pct(p2)}), it needs about ${n.toLocaleString('en-US')} users per variant to tell them apart; the smaller has ${have.toLocaleString('en-US')}.`;
}

/** Complementary error function (Numerical Recipes erfcc, error below 1.2e-7). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

/** The wiring mistakes that leave a healthy-looking dashboard over numbers that mean nothing. */
export function wiringProblems(report: Pick<ExperimentReport, 'split' | 'metrics'>): string[] {
  const out: string[] = [];
  const rows = report.metrics[0]?.rows ?? [];
  const total = rows.reduce((s, r) => s + r.users, 0);
  if (total >= MIN_EXPECTED) {
    for (const s of report.split.filter((v) => v.percent > 0)) {
      const users = rows.find((r) => r.variant === s.variant)?.users ?? 0;
      if (users === 0) out.push(`No users in \`${s.variant}\` (${s.percent}% of the split) out of ${total}: the assignment isn't reaching the code that shows it. Read the flag where you render it.`);
    }
  }
  for (const m of report.metrics) {
    const users = m.rows.reduce((s, r) => s + r.users, 0);
    if (users >= 100 && m.rows.every((r) => r.conversions === 0)) {
      out.push(`${users} users counted but no "${m.name}" conversions: its event isn't firing. Track it with the same identifier as the flag, when the thing happens, not on page load.`);
    }
  }
  return out;
}

/** When the interval on the best variant's lift still spans zero: the data fits it being worse as well as better. */
export function crossesZero(report: Pick<ExperimentReport, 'metrics'>): string | null {
  const rows = report.metrics[0]?.rows ?? [];
  const best = rows.filter((r) => r.variant !== CONTROL && r.ciLow !== null && r.ciHigh !== null)
    .sort((a, b) => (b.chanceToWin ?? 0) - (a.chanceToWin ?? 0))[0];
  if (!best || !(best.ciLow! < 0 && best.ciHigh! > 0)) return null;
  return `The interval on \`${best.variant}\`'s lift runs from ${signed(best.ciLow)} to ${signed(best.ciHigh)}, across zero: the data still fits it being worse as well as better. That isn't a win yet.`;
}
