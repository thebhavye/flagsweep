// Setting up a Flagsmith experiment from a request ("test 'Buy now' against
// 'Checkout' on the buy button, measured by purchases"), checked against the
// code first.
//
// Creating an experiment is easy; creating one that measures anything is not.
// It silently measures the wrong thing, or nothing, when:
//   - nothing in the code reads the flag;
//   - a read shows the variant without recording an exposure, so the users
//     who see it there are left out of the results (Flagsmith counts only
//     exposed users). In our Track 1 run, that turned a −1.7% change into a
//     "+36.7%, 97% chance to win";
//   - the code never checks for a variant's value, so its users get the
//     control experience;
//   - nothing sends the metric's event, so nobody can ever convert.
// Each is a reason to refuse, with what to change. Only a plan that passes
// gets a plan id; applying it needs the person's approval.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { unexposedReads } from '../analyze/exposure.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature, MultivariateOption } from '../flagsmith/types.js';
import { listSourceFiles } from '../scan/files.js';
import type { FlagReference, ScanResult } from '../scan/types.js';

export interface ExperimentRequest {
  flag: string;
  /** The value everyone not in a variant gets: the control. */
  control: string;
  /** The values being tested against it. */
  variants: string[];
  /** Events whose occurrence is measured, e.g. "purchase". */
  metrics: { event: string; name?: string; direction?: 'up' | 'down' }[];
  environment: string;
  name?: string;
  hypothesis?: string;
}

export interface MetricEvidence {
  event: string;
  /** Where the code sends it. Empty: nowhere in the scanned code. */
  sentAt: string[];
  /** Existing Flagsmith metric for this event, if any. */
  metricId?: number;
  name: string;
  direction: 'up' | 'down';
}

export interface ExperimentPlanDetails {
  request: ExperimentRequest;
  environment: Environment;
  /** The feature, when it exists already. */
  feature?: Pick<Feature, 'id' | 'name'>;
  /** Variant values that already have a keyed option, and their option ids. */
  options: { value: string; id: number }[];
  /** Variant values the plan adds as options. */
  newOptions: string[];
  metrics: MetricEvidence[];
  needsWarehouse: boolean;
  /** What was checked and passed, for the person to read. */
  checks: string[];
  /** Reasons not to create it. Any one means no plan. */
  problems: string[];
  /** Fine to go ahead, but worth knowing. */
  notes: string[];
}

const EVENT_CALL = /\b(trackEvent|track_event|track)\(\s*(['"`])([^'"`]+)\2/g;

/** Where the code sends each event: `file:line` for `trackEvent('x')`, `track_event("x")`, OpenFeature `track('x')`. */
export function findEventCalls(roots: string[], events: string[], exclude?: string[]): Map<string, string[]> {
  const found = new Map(events.map((e) => [e, [] as string[]]));
  for (const root of roots) {
    const prefix = roots.length > 1 ? `${path.basename(root)}/` : '';
    for (const file of listSourceFiles(root, { exclude })) {
      let text: string;
      try {
        text = readFileSync(path.join(root, file), 'utf8');
      } catch {
        continue;
      }
      for (const match of text.matchAll(EVENT_CALL)) {
        const sites = found.get(match[3]!);
        if (sites) sites.push(`${prefix}${file}:${text.slice(0, match.index).split('\n').length}`);
      }
    }
  }
  return found;
}

/** The string values the code compares the flag's value with, if any read compares it. */
function comparedValues(references: FlagReference[]): Set<string> | undefined {
  const values = references.flatMap((r) => r.compared ?? []).map((c) => c.value).filter((v): v is string => typeof v === 'string');
  return values.length > 0 ? new Set(values) : undefined;
}

export async function planExperiment(
  request: ExperimentRequest,
  context: { client: FlagsmithClient; projectId: number; scan: ScanResult; roots: string[]; exclude?: string[] },
): Promise<ExperimentPlanDetails | { error: string }> {
  const { client, projectId, scan } = context;
  const variants = [...new Set(request.variants.map((v) => v.trim()).filter(Boolean))].filter((v) => v !== request.control);
  if (variants.length === 0) return { error: 'Name at least one variant value different from the control.' };
  if (request.metrics.length === 0) return { error: 'Name at least one metric event to measure, such as "purchase".' };

  const environments = await client.listEnvironments(projectId);
  const environment = environments.find((e) => e.name.toLowerCase() === request.environment.toLowerCase());
  if (!environment) return { error: `No environment "${request.environment}". Environments: ${environments.map((e) => e.name).join(', ')}.` };

  const checks: string[] = [];
  const problems: string[] = [];
  const notes: string[] = [];

  // ---- the code ------------------------------------------------------------
  const references = scan.references.filter((r) => r.flag === request.flag);
  if (references.length === 0) {
    problems.push(`Nothing in the code reads "${request.flag}", so no one would see a variant and the experiment would measure nothing. Read it where the change is shown, with getExperimentFlag() (useExperiment() in React, get_experiment_flag() in Python), then plan again.`);
  } else {
    const unexposed = unexposedReads(references, { wrappers: scan.wrappers ?? [], exposureHook: Boolean(scan.exposureHook) });
    if (unexposed.length > 0) {
      for (const ref of unexposed) {
        problems.push(`${ref.file}:${ref.line} shows "${request.flag}" with ${ref.method}(), which records no exposure: everyone who sees the variant there would be left out of the results. Read it with getExperimentFlag() (useExperiment() in React, get_experiment_flag() in Python) there, or call trackExposureEvent().`);
      }
    } else {
      checks.push(`Every read of "${request.flag}" that shows the variant records an exposure: ${references.map((r) => `${r.file}:${r.line} ${r.method}()`).join(', ')}.`);
    }
    const compared = comparedValues(references);
    if (compared) {
      const unhandled = variants.filter((v) => !compared.has(v));
      for (const value of unhandled) {
        problems.push(`The code compares "${request.flag}" with ${[...compared].map((c) => JSON.stringify(c)).join(', ')}, never with ${JSON.stringify(value)}: users in that variant would get the same as the control. Use the value the code checks for, or handle ${JSON.stringify(value)} in the code.`);
      }
      if (unhandled.length === 0) checks.push(`The code handles every variant value: ${variants.map((v) => JSON.stringify(v)).join(', ')}.`);
    } else {
      notes.push(`The code doesn't compare "${request.flag}" with literal values (it may use them as labels or keys), so whether each variant's value is handled couldn't be checked.`);
    }
  }

  for (const s of scan.setup ?? []) problems.push(`${s.file}:${s.line} ${s.message} ${s.hint}`);

  const sent = findEventCalls(context.roots, request.metrics.map((m) => m.event), context.exclude);
  const existingMetrics = await client.listExperimentMetrics(environment.api_key);
  const metrics: MetricEvidence[] = request.metrics.map((m) => {
    const existing = existingMetrics.find((x) => x.definition?.event === m.event);
    return { event: m.event, sentAt: sent.get(m.event) ?? [], metricId: existing?.id, name: existing?.name ?? m.name ?? m.event, direction: m.direction ?? 'up' };
  });
  for (const metric of metrics) {
    if (metric.sentAt.length === 0) {
      problems.push(`Nothing in the code sends the "${metric.event}" event, so no one could ever convert on it. Send it where it happens (flagsmith.trackEvent("${metric.event}", …) or track_event("${metric.event}", …)), or, if another repository sends it, add that repository to the ones Flagsweep scans.`);
    } else {
      checks.push(`"${metric.event}" is sent at ${metric.sentAt.join(', ')}.`);
    }
  }

  // ---- Flagsmith -------------------------------------------------------------
  const feature = (await client.listFeatures(projectId)).find((f) => f.name === request.flag);
  const options: { value: string; id: number }[] = [];
  const newOptions: string[] = [];
  if (feature?.is_archived) problems.push(`"${request.flag}" is archived in Flagsmith. Unarchive it first.`);
  if (feature) {
    const optionValue = (o: MultivariateOption) => o.string_value ?? (o.integer_value !== null ? String(o.integer_value) : o.boolean_value !== null ? String(o.boolean_value) : '');
    const current = await client.listMultivariateOptions(projectId, feature.id);
    for (const value of variants) {
      const option = current.find((o) => optionValue(o) === value);
      if (!option) newOptions.push(value);
      else if (!option.key) problems.push(`"${request.flag}" has a variant ${JSON.stringify(value)} with no key, and Flagsmith records no exposures for a variant without one. Remove that option (or give it a key) in the dashboard, then plan again.`);
      else options.push({ value, id: option.id });
    }
    const running = (await client.listExperiments(environment.api_key))
      .find((e) => (typeof e.feature === 'number' ? e.feature : e.feature.id) === feature.id && e.status !== 'completed');
    if (running) problems.push(`Experiment "${running.name}" on "${request.flag}" is still ${running.status} in ${environment.name}; Flagsmith allows one per flag at a time. Complete it first.`);
  } else {
    newOptions.push(...variants);
    notes.push(`"${request.flag}" doesn't exist in Flagsmith yet: it will be created, serving ${JSON.stringify(request.control)} to everyone outside the experiment.`);
  }
  if (environment.use_v2_feature_versioning) notes.push(`${environment.name} uses feature versioning; Flagsmith manages the experiment's rollout itself.`);

  const needsWarehouse = (await client.listWarehouseConnections(environment.api_key)).length === 0;
  if (needsWarehouse) notes.push(`${environment.name} has nowhere to store events yet: the plan connects Flagsmith's own database as the warehouse.`);

  return { request: { ...request, variants }, environment, feature: feature && { id: feature.id, name: feature.name }, options, newOptions, metrics, needsWarehouse, checks, problems, notes };
}

/** Each variant's share: an even split between the control and every variant. */
export function evenSplit(variantCount: number): number {
  return Math.floor((100 / (variantCount + 1)) * 100) / 100;
}

/** Carry out a plan that passed. Returns the started experiment. */
export async function applyExperiment(plan: ExperimentPlanDetails, client: FlagsmithClient, projectId: number): Promise<{ id: number; name: string; status: string }> {
  const { request, environment } = plan;
  const key = environment.api_key;
  if (plan.needsWarehouse) await client.createWarehouseConnection(key);
  const feature = plan.feature ?? await client.createFeature(projectId, {
    name: request.flag,
    default_enabled: true,
    initial_value: request.control,
    description: request.hypothesis ?? null,
  });
  const options = [...plan.options];
  for (const value of plan.newOptions) {
    const option = await client.createMultivariateOption(projectId, feature.id, { type: 'unicode', string_value: value, key: value, default_percentage_allocation: 0 });
    options.push({ value, id: option.id });
  }
  const metricIds: { metric: number; expected_direction: 'increase' | 'decrease' }[] = [];
  for (const metric of plan.metrics) {
    const id = metric.metricId ?? (await client.createExperimentMetric(key, { name: metric.name, aggregation: 'occurrence', direction: metric.direction, definition: { version: 1, event: metric.event } })).id;
    metricIds.push({ metric: id, expected_direction: metric.direction === 'up' ? 'increase' : 'decrease' });
  }
  const share = evenSplit(request.variants.length);
  const experiment = await client.createExperiment(key, {
    feature: feature.id,
    name: request.name ?? `${request.flag}: ${request.variants.join(' / ')} vs ${request.control}`,
    // Flagsmith requires one.
    hypothesis: request.hypothesis?.trim() || `${request.variants.map((v) => JSON.stringify(v)).join(' or ')} does better than ${JSON.stringify(request.control)} on ${request.metrics.map((m) => m.event).join(' and ')}.`,
    metrics: metricIds,
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: request.control },
      multivariate_feature_state_values: request.variants.map((value) => ({ multivariate_feature_option: options.find((o) => o.value === value)!.id, percentage_allocation: share })),
    },
  });
  return client.startExperiment(key, experiment.id);
}

/** The plan, as the person reads it. */
export function renderExperimentPlan(plan: ExperimentPlanDetails): string {
  const { request } = plan;
  const share = evenSplit(request.variants.length);
  const lines = [
    `Experiment on "${request.flag}" in ${plan.environment.name}: ${request.variants.map((v) => JSON.stringify(v)).join(', ')} against the control ${JSON.stringify(request.control)}, ${share}% of users each${request.variants.length > 1 ? '' : ' way'}; measured by ${plan.metrics.map((m) => `${m.event} (${m.direction === 'up' ? 'higher' : 'lower'} is better)`).join(', ')}.`,
  ];
  if (plan.problems.length > 0) {
    lines.push('', 'It would not measure what you think:', ...plan.problems.map((p) => `  ✗ ${p}`));
  }
  if (plan.checks.length > 0) lines.push('', 'Checked against the code:', ...plan.checks.map((c) => `  ✓ ${c}`));
  if (plan.notes.length > 0) lines.push('', ...plan.notes.map((n) => `  · ${n}`));
  const creates = [
    ...(plan.needsWarehouse ? ['the event warehouse (Flagsmith\'s own database)'] : []),
    ...(plan.feature ? [] : [`the flag "${request.flag}"`]),
    ...plan.newOptions.map((v) => `the variant ${JSON.stringify(v)}`),
    ...plan.metrics.filter((m) => m.metricId === undefined).map((m) => `the metric "${m.name}"`),
  ];
  if (plan.problems.length === 0) {
    lines.push('', `Applying creates ${creates.length > 0 ? `${creates.join(', ')}, and ` : ''}the experiment, and starts it.`);
    lines.push('These checks ran on the code here: deploy any change you just made before starting, or the live code is what gets measured.');
  }
  return lines.join('\n');
}
