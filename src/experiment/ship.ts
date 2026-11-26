// Ship an experiment's winner to everyone, after a person approves.
//
// "Complete the experiment with the winner" isn't enough on its own: on
// Flagsmith 2.294.0 it left the environment default serving the control and
// the experiment's rollout override still splitting users, and that override
// can't be edited once the experiment is completed. So the winner is set in
// both places while the experiment is still running, then it's completed,
// then real evaluations confirm every user gets it.

import { percent } from '../analyze/classify.js';
import { decideWinner, CONTROL } from '../analyze/experiment.js';
import { unexposedReads } from '../analyze/exposure.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Experiment, FeatureStateValue } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import type { ScanResult } from '../scan/types.js';

export interface ShipPlan {
  flag: string;
  environment: Environment;
  experiment: Pick<Experiment, 'id' | 'name' | 'status'>;
  featureId: number;
  /** The winning variant's key, or "control". */
  winner: string;
  /** The value users get once it ships. */
  value: FeatureStateValue;
  /** The winning option's id; undefined when control wins. */
  optionId?: number;
  /** Every variant option, so each gets its weight. */
  options: { id: number; key: string | null }[];
  controlValue: FeatureStateValue;
  evidence: string[];
  problems: string[];
}

const featureOf = (e: { feature: number | { id: number } }) => (typeof e.feature === 'number' ? e.feature : e.feature.id);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export async function planShip(
  request: { flag: string; environment: string; threshold?: number },
  context: { client: FlagsmithClient; projectId: number; scan: ScanResult },
): Promise<ShipPlan | { error: string }> {
  const { client, projectId, scan } = context;
  const environment = (await client.listEnvironments(projectId)).find((e) => e.name.toLowerCase() === request.environment.toLowerCase());
  if (!environment) return { error: `No environment "${request.environment}".` };
  const feature = (await client.listFeatures(projectId)).find((f) => f.name === request.flag);
  if (!feature) return { error: `No flag named "${request.flag}".` };
  const experiment = (await client.listExperiments(environment.api_key)).find((e) => featureOf(e) === feature.id && e.status !== 'completed' && e.status !== 'created');
  if (!experiment) return { error: `No running experiment on "${request.flag}" in ${environment.name}.` };

  const results = await client.getExperimentResults(environment.api_key, experiment.id);
  const verdict = decideWinner(results?.payload ?? null, { threshold: request.threshold });
  const problems: string[] = [];
  const evidence: string[] = [];
  const metric = results?.payload?.metrics[0];
  if (metric) {
    for (const [variant, stats] of Object.entries(metric.variants)) {
      if (stats) evidence.push(`${variant}: ${stats.n} users counted, ${stats.n ? pct(stats.sum / stats.n) : '–'} converted`);
    }
  }
  if (verdict.kind !== 'winner') problems.push(`No winner yet: ${verdict.reason}.`);
  else evidence.push(verdict.variant === CONTROL ? `Control wins: every variant is at or below a ${pct(1 - (request.threshold ?? 0.95))} chance to win.` : `"${verdict.variant}" wins with a ${percent(verdict.chanceToWin)} chance to beat control${verdict.lift !== null ? ` (${verdict.lift >= 0 ? '+' : ''}${pct(verdict.lift)})` : ''}.`);

  // Results from code that doesn't record every exposure describe only some users.
  const references = scan.references.filter((r) => r.flag === request.flag);
  const unexposed = unexposedReads(references, { wrappers: scan.wrappers ?? [], exposureHook: Boolean(scan.exposureHook) });
  for (const ref of unexposed) problems.push(`${ref.file}:${ref.line} shows the variant with ${ref.method}(), which records no exposure: the results leave out everyone who saw it there, so the winner may be wrong.`);

  const options = await client.listMultivariateOptions(projectId, feature.id);
  const states = await client.listAllFeatureStates(environment.id);
  const base = states.find((s) => s.feature === feature.id && s.identity === null && s.feature_segment === null);
  const controlValue = base ? plainValue(base.feature_state_value) : null;
  let optionId: number | undefined;
  let value: FeatureStateValue = controlValue;
  const winner = verdict.kind === 'winner' ? verdict.variant : '';
  if (verdict.kind === 'winner' && verdict.variant !== CONTROL) {
    const option = options.find((o) => o.key === verdict.variant);
    if (!option) problems.push(`Variant "${verdict.variant}" isn't an option of "${request.flag}" any more.`);
    else {
      optionId = option.id;
      value = option.string_value ?? option.integer_value ?? option.boolean_value;
    }
  }
  return {
    flag: request.flag, environment, experiment: { id: experiment.id, name: experiment.name, status: experiment.status },
    featureId: feature.id, winner, value, optionId, options: options.map((o) => ({ id: o.id, key: o.key })), controlValue, evidence, problems,
  };
}

/** Ship it: the rollout and the default to the winner, then complete; returns how many sampled users got the winner. */
export async function applyShip(plan: ShipPlan, client: FlagsmithClient, sample = 20): Promise<{ got: number; of: number; values: Record<string, number> }> {
  const key = plan.environment.api_key;
  const weights = plan.options.map((o) => ({ id: o.id, weight: o.id === plan.optionId ? 100 : 0 }));
  await client.setExperimentRollout(key, plan.experiment.id, {
    enabled: true,
    rollout_percentage: 100,
    feature_state_value: { type: 'string', value: plan.controlValue === null ? '' : String(plan.controlValue) },
    multivariate_feature_state_values: weights.map((w) => ({ multivariate_feature_option: w.id, percentage_allocation: w.weight })),
  });
  await client.setVariantWeights(key, plan.featureId, weights);
  await client.completeExperiment(key, plan.experiment.id, plan.optionId === undefined ? { rollout_decision: 'control' } : { rollout_decision: 'variant', rollout_variant: plan.optionId });
  const values: Record<string, number> = {};
  for (let i = 0; i < sample; i++) {
    const flags = await client.identityFlags(key, `flagsweep-verify-${Date.now()}-${i}`);
    const got = flags.find((f) => f.feature.id === plan.featureId);
    const v = String(got ? plainValue(got.feature_state_value) : null);
    values[v] = (values[v] ?? 0) + 1;
  }
  return { got: values[String(plan.value)] ?? 0, of: sample, values };
}

export function renderShipPlan(plan: ShipPlan): string {
  const lines = [`Experiment "${plan.experiment.name}" on "${plan.flag}" in ${plan.environment.name}:`];
  for (const e of plan.evidence) lines.push(`  · ${e}`);
  if (plan.problems.length > 0) lines.push('', 'Not ready to ship:', ...plan.problems.map((p) => `  ✗ ${p}`));
  else lines.push('', `Shipping gives everyone ${JSON.stringify(plan.value)} (${plan.winner}): the experiment's users and the environment default, then completes the experiment and checks real evaluations.`);
  return lines.join('\n');
}
