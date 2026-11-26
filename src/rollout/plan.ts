// A gradual rollout, one step at a time: the new code behind a flag goes
// from off to a percentage of users, up, and finally to everyone; or back to
// 0 the moment something looks wrong.
//
// How it is done in Flagsmith: a feature-specific segment "<flag>-rollout"
// with a percentage split on the identity key, and a segment override that
// turns the flag on for it. The environment default stays off until the
// last step, which turns it on for everyone and removes the segment, so the
// flag then reads as finished and the sweep can take it out of the code.
//
// Every step is checked first: the code must read the flag (otherwise the
// rollout ships nothing), and turning it on must not break any read of it.

import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature, FeatureStateValue, Segment, SegmentRule } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import { fetchFlagState, previewChange } from '../guard/preview.js';
import type { ScanResult } from '../scan/types.js';

export const rolloutSegmentName = (flag: string) => `${flag}-rollout`;

export function percentageRules(percent: number): SegmentRule[] {
  return [{ type: 'ALL', rules: [{ type: 'ANY', conditions: [{ operator: 'PERCENTAGE_SPLIT', property: '$.identity.key', value: String(percent) }] }] }];
}

/** The percentage a rollout segment's rules give, if they are a single percentage split. */
export function percentageOf(segment: Pick<Segment, 'rules'>): number | undefined {
  const conditions = segment.rules.flatMap((r) => [...(r.conditions ?? []), ...(r.rules ?? []).flatMap((x) => x.conditions ?? [])]);
  const split = conditions.find((c) => c.operator === 'PERCENTAGE_SPLIT');
  return split ? Number(split.value) : undefined;
}

export interface RolloutState {
  environment: Environment;
  feature?: Pick<Feature, 'id' | 'name'>;
  /** The environment default: on for everyone? */
  defaultOn: boolean;
  defaultStateId?: number;
  /** The environment default's value, kept when the rollout turns it on or off. */
  defaultValue: FeatureStateValue;
  segment?: Segment;
  /** Whether the rollout segment has its override in this environment. */
  overrideInEnvironment: boolean;
  /** Share of users the flag is on for now. */
  percent: number;
}

export interface RolloutPlan {
  flag: string;
  target: number;
  current: RolloutState;
  /** What applying does, in order, for the person to read. */
  steps: string[];
  checks: string[];
  problems: string[];
  notes: string[];
}

export async function readRollout(client: FlagsmithClient, projectId: number, flag: string, environment: Environment): Promise<RolloutState> {
  const feature = (await client.listFeatures(projectId)).find((f) => f.name === flag);
  if (!feature) return { environment, defaultOn: false, defaultValue: null, overrideInEnvironment: false, percent: 0 };
  const states = (await client.listAllFeatureStates(environment.id)).filter((s) => s.feature === feature.id);
  const base = states.find((s) => s.identity === null && s.feature_segment === null);
  const segment = (await client.listSegmentsWithRules(projectId)).find((s) => s.name === rolloutSegmentName(flag) && (s.feature ?? feature.id) === feature.id);
  const featureSegments = segment ? await client.listFeatureSegments(environment.id, feature.id) : [];
  const featureSegment = segment && featureSegments.find((f) => f.segment === segment.id);
  const override = featureSegment && states.find((s) => s.feature_segment === featureSegment.id);
  const defaultOn = base?.enabled ?? false;
  const percent = defaultOn ? 100 : override?.enabled && segment ? percentageOf(segment) ?? 0 : 0;
  return { environment, feature: { id: feature.id, name: feature.name }, defaultOn, defaultStateId: base?.id, defaultValue: base ? plainValue(base.feature_state_value) : null, segment, overrideInEnvironment: Boolean(override), percent };
}

export async function planRollout(
  request: { flag: string; environment: string; percent: number },
  context: { client: FlagsmithClient; projectId: number; scan: ScanResult },
): Promise<RolloutPlan | { error: string }> {
  const { client, projectId, scan } = context;
  const target = Math.round(request.percent);
  if (!(target >= 0 && target <= 100)) return { error: 'The percentage must be between 0 and 100.' };
  const environments = await client.listEnvironments(projectId);
  const environment = environments.find((e) => e.name.toLowerCase() === request.environment.toLowerCase());
  if (!environment) return { error: `No environment "${request.environment}". Environments: ${environments.map((e) => e.name).join(', ')}.` };

  const current = await readRollout(client, projectId, request.flag, environment);
  const checks: string[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  const steps: string[] = [];

  // ---- the code ----------------------------------------------------------------
  const references = scan.references.filter((r) => r.flag === request.flag);
  if (references.length === 0 && target > 0) {
    problems.push(`Nothing in the code reads "${request.flag}", so turning it on changes nothing. Put the new code behind it first (for example \`if (flagsmith.hasFeature('${request.flag}'))\`), then plan again.`);
  } else if (references.length > 0) {
    checks.push(`The code reads "${request.flag}" at ${references.map((r) => `${r.file}:${r.line}`).join(', ')}.`);
  }
  if (environment.use_v2_feature_versioning) problems.push(`${environment.name} uses feature versioning; roll it out from the dashboard.`);

  // Turning it on must not break a read: the same check as the guard, on the value users will get.
  if (current.feature && target > 0 && references.length > 0) {
    const state = await fetchFlagState(client, projectId, request.flag);
    if (state && state.environments.some((e) => e.id === environment.id)) {
      const base = (state.states.get(environment.id) ?? []).find((s) => s.identity === null && s.feature_segment === null);
      if (base) {
        const value = plainValue(base.feature_state_value);
        const verdict = previewChange(references, state, { environment, enabled: true, value });
        if (verdict.introduced.length > 0) {
          for (const m of verdict.introduced) problems.push(`Turned on, ${m.file}:${m.line} breaks: ${m.message}`);
        } else {
          checks.push(`Turned on, every read of "${request.flag}" handles the value users get.`);
        }
      }
    }
  }

  // ---- the steps ----------------------------------------------------------------
  if (target === current.percent && !(target === 100 && current.segment)) {
    problems.push(`"${request.flag}" is already on for ${target}% of users in ${environment.name}.`);
  }
  if (!current.feature) {
    steps.push(`Create the flag "${request.flag}", off in every environment.`);
  }
  if (target === 100) {
    steps.push(`Turn "${request.flag}" on for everyone in ${environment.name} (the environment default).`);
    if (current.segment) steps.push(`Remove the "${current.segment.name}" segment: the rollout is done.`);
    notes.push(`Afterwards the flag is on everywhere it's rolled out; once it is in every environment, \`flagsweep sweep\` removes it from the code.`);
  } else {
    if (current.defaultOn) steps.push(`Turn the environment default off in ${environment.name}, so only the rollout's ${target}% get it.`);
    steps.push(current.segment
      ? `Set the "${current.segment.name}" segment to ${target}% of users (from ${percentageOf(current.segment) ?? 0}%).`
      : `Create the "${rolloutSegmentName(request.flag)}" segment: ${target}% of users, split on the identity key.`);
    if (!current.overrideInEnvironment) steps.push(`Turn "${request.flag}" on for that segment in ${environment.name}.`);
    if (target > current.percent && current.percent > 0 && target > current.percent * 5) {
      notes.push(`That's a big jump, from ${current.percent}% to ${target}%. Smaller steps (for example 5 → 25 → 50 → 100) limit who a bug reaches.`);
    }
  }
  if (target > 0) notes.push(`Roll back at any time: plan this rollout at 0%.`);

  return { flag: request.flag, target, current, steps, checks, problems, notes };
}

export async function applyRollout(plan: RolloutPlan, client: FlagsmithClient, projectId: number): Promise<number> {
  const { flag, target } = plan;
  const environment = plan.current.environment;
  let feature = plan.current.feature;
  if (!feature) feature = await client.createFeature(projectId, { name: flag, default_enabled: false });
  const state = await readRollout(client, projectId, flag, environment);

  if (target === 100) {
    if (state.defaultStateId !== undefined) await client.updateFeatureState(environment.api_key, state.defaultStateId, { enabled: true, feature_state_value: state.defaultValue });
    if (state.segment) await client.deleteSegment(projectId, state.segment.id);
    return 100;
  }
  if (state.defaultOn && state.defaultStateId !== undefined) {
    await client.updateFeatureState(environment.api_key, state.defaultStateId, { enabled: false, feature_state_value: state.defaultValue });
  }
  const segment = state.segment
    ? await client.updateSegment(projectId, state.segment.id, { name: state.segment.name, feature: feature.id, rules: percentageRules(target) })
    : await client.createSegment(projectId, { name: rolloutSegmentName(flag), feature: feature.id, rules: percentageRules(target), description: `Gradual rollout of ${flag}, managed by flagsweep.` });
  if (!state.overrideInEnvironment) await client.createSegmentOverride(environment.api_key, feature.id, segment.id, true);
  return target;
}

export function renderRolloutPlan(plan: RolloutPlan): string {
  const lines = [`Roll out "${plan.flag}" in ${plan.current.environment.name}: ${plan.current.percent}% → ${plan.target}% of users.`];
  if (plan.problems.length > 0) lines.push('', 'Not safe to do:', ...plan.problems.map((p) => `  ✗ ${p}`));
  if (plan.checks.length > 0) lines.push('', 'Checked:', ...plan.checks.map((c) => `  ✓ ${c}`));
  if (plan.problems.length === 0) lines.push('', 'Applying will:', ...plan.steps.map((s, i) => `  ${i + 1}. ${s}`));
  if (plan.notes.length > 0) lines.push('', ...plan.notes.map((n) => `  · ${n}`));
  return lines.join('\n');
}
