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
  lines.push(report.srm === null
    ? '- Sample ratio: not computed yet.'
    : report.srm < 0.001
      ? `- ✗ Sample ratio mismatch (p = ${report.srm.toExponential(2)}): users didn't land in the split configured. Find out why before reading the results; a read that records no exposure is the usual cause.`
      : `- ✓ Sample ratio: users split as configured (p = ${report.srm.toFixed(3)}).`);
  lines.push(report.unexposed.length === 0
    ? '- ✓ Every read in the code that shows a variant records an exposure.'
    : `- ✗ ${report.unexposed.join(', ')} show the variant without recording an exposure: users who see it there aren't counted.`);
  for (const s of report.setup ?? []) lines.push(`- ✗ ${s}`);
  lines.push('');

  lines.push('## Results', '');
  if (report.metrics.length === 0) lines.push('No results computed yet. Refresh them in Flagsmith, at most every 5 minutes.', '');
  for (const m of report.metrics) {
    lines.push(`**${m.name}**`, '');
    lines.push('| Variant | Users | Conversions | Rate | Lift vs control | 95% interval | Chance to beat control |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const r of m.rows) {
      lines.push(`| \`${r.variant}\` | ${r.users} | ${r.conversions} | ${pct(r.rate)} | ${r.variant === CONTROL ? 'baseline' : signed(r.lift)} | ${r.ciLow === null ? '–' : `${signed(r.ciLow)} to ${signed(r.ciHigh)}`} | ${r.variant === CONTROL ? '–' : pct(r.chanceToWin)} |`);
    }
    lines.push('');
  }
  if (report.asOf) lines.push(`Results as of ${day(report.asOf)}.${report.refreshNote ? ` ${report.refreshNote}` : ''}`, '');

  lines.push('## Decision', '');
  const trusted = report.unexposed.length === 0 && (report.setup ?? []).length === 0;
  if (verdict.kind === 'untrustworthy') lines.push(`**No decision.** ${capital(verdict.reason)}.`);
  else if (verdict.kind === 'winner') {
    lines.push(verdict.variant === CONTROL
      ? `**Keep the control.** Every variant has at most a ${pct(1 - threshold, 0)} chance to beat it.`
      : `**\`${verdict.variant}\` wins**: a ${pct(verdict.chanceToWin)} chance to beat control${verdict.lift !== null ? `, ${signed(verdict.lift)} on ${report.metrics.find((m) => m.id === verdict.metricId)?.name ?? 'the metric'}` : ''}.`);
    lines.push('', trusted
      ? `Next: \`flagsweep ship ${report.flag} --env "${report.environment.name}"\` gives everyone the winner and checks real evaluations. It asks first.`
      : 'Fix the problems above first: the users they leave out could change the result.');
  } else {
    lines.push(`**Not decided yet**: ${verdict.reason}.`, '', `A variant needs a ${pct(threshold, 0)} chance to beat control (or control needs every variant at ${pct(1 - threshold, 0)} or below). Keep it running, or stop it without a winner.`);
  }
  return lines.join('\n') + '\n';
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
