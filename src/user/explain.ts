// Which flags one user sees, why, and what the code does with each.
//
// Flagsmith can say what a user gets. It can't say what that means in the
// code: that get_integer_value() turns this user's "12.5" into 0, or that
// this user is in an experiment's variant on a page that doesn't record it.
// This puts the two together for one identity.

import { findMismatches, possibleOutcomes, variantKeys } from '../analyze/mismatch.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature, FeatureState, FeatureStateValue } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import type { FlagReference, ScanResult } from '../scan/types.js';
import { unexposedReads } from '../analyze/exposure.js';

export interface UserFlag {
  flag: string;
  enabled: boolean;
  value: FeatureStateValue;
  /** Why this user gets it: "environment default", "identity override", "segment override (beta)", "experiment …", "percentage split". */
  why: string;
  /** What each read in the code does with it. */
  reads: { at: string; outcome: string; ok: boolean }[];
}

export interface UserExplanation {
  identifier: string;
  environment: string;
  /** Flags the code reads, with what each read gets. */
  read: UserFlag[];
  /** Other flags this user gets that no code here reads. */
  unread: number;
}

const show = (enabled: boolean, value: FeatureStateValue) => `${enabled ? 'on' : 'off'}${value === null || value === '' ? '' : ` ${JSON.stringify(value)}`}`;

export async function explainUser(options: {
  client: FlagsmithClient;
  projectId: number;
  environment: string;
  identifier: string;
  traits?: Record<string, string | number | boolean>;
  scan: ScanResult;
}): Promise<UserExplanation | { error: string }> {
  const { client, projectId, identifier, scan } = options;
  const environments = await client.listEnvironments(projectId);
  const environment = environments.find((e) => e.name.toLowerCase() === options.environment.toLowerCase());
  if (!environment) return { error: `No environment "${options.environment}". Environments: ${environments.map((e) => e.name).join(', ')}.` };

  const [flags, features, states, experiments, identities] = await Promise.all([
    client.identityFlags(environment.api_key, identifier, options.traits ?? {}),
    client.listFeatures(projectId),
    client.listAllFeatureStates(environment.id),
    client.listExperiments(environment.api_key).catch(() => []),
    client.findIdentities(environment.api_key, identifier).catch(() => []),
  ]);
  const identityId = identities.find((i) => i.identifier === identifier)?.id;
  const segmentNames = new Map<number, string>();

  const read: UserFlag[] = [];
  let unread = 0;
  for (const flag of flags) {
    const references = scan.references.filter((r) => r.flag === flag.feature.name);
    if (references.length === 0) {
      unread++;
      continue;
    }
    const feature = features.find((f) => f.id === flag.feature.id);
    const value = plainValue(flag.feature_state_value);
    const why = await reasonFor(feature, flag.enabled, value, states.filter((s) => s.feature === flag.feature.id), identityId, experiments, environment, client, segmentNames, projectId);
    read.push({ flag: flag.feature.name, enabled: flag.enabled, value, why, reads: readsFor(references, feature, flag.enabled, value, environment, scan, experiments.some((e) => featureOf(e) === flag.feature.id && e.status === 'running')) });
  }
  read.sort((a, b) => Number(a.reads.every((r) => r.ok)) - Number(b.reads.every((r) => r.ok)) || a.flag.localeCompare(b.flag));
  return { identifier, environment: environment.name, read, unread };
}

const featureOf = (e: { feature: number | { id: number } }) => (typeof e.feature === 'number' ? e.feature : e.feature.id);

async function reasonFor(
  feature: Feature | undefined,
  enabled: boolean,
  value: FeatureStateValue,
  states: FeatureState[],
  identityId: number | undefined,
  experiments: { name: string; status: string; feature: number | { id: number } }[],
  environment: Environment,
  client: FlagsmithClient,
  segmentNames: Map<number, string>,
  projectId: number,
): Promise<string> {
  const same = (s: FeatureState) => s.enabled === enabled && plainValue(s.feature_state_value) === value;
  if (identityId !== undefined && states.some((s) => s.identity === identityId)) return 'identity override (set for this user)';
  const running = feature && experiments.find((e) => featureOf(e) === feature.id && e.status === 'running');
  const option = feature?.multivariate_options.find((o) => (o.string_value ?? o.integer_value ?? o.boolean_value) === value);
  if (running) return `experiment "${running.name}": ${option ? `variant "${option.key ?? value}"` : 'control'}`;
  const base = states.find((s) => s.identity === null && s.feature_segment === null);
  if (base && same(base)) return 'environment default';
  const segment = states.find((s) => s.feature_segment !== null && s.identity === null && (same(s) || (option && s.multivariate_feature_state_values.some((m) => m.multivariate_feature_option === option.id && m.percentage_allocation > 0))));
  if (segment) {
    let name = segmentNames.get(segment.feature_segment!);
    if (name === undefined) {
      const fs = await client.getFeatureSegment(segment.feature_segment!).catch(() => undefined);
      name = fs ? (await client.listSegments(projectId).catch(() => [])).find((s) => s.id === fs.segment)?.name ?? `segment ${fs.segment}` : 'a segment';
      segmentNames.set(segment.feature_segment!, name);
    }
    return /^experiment-\d+-rollout$/.test(name)
      ? `the rollout of a completed experiment (${name}), still live: see flagsweep audit`
      : `segment override (${name})`;
  }
  if (option) return `percentage split: variant "${option.key ?? value}"`;
  return `not the ${environment.name} default; from a segment or override Flagsweep couldn't match`;
}

function readsFor(references: FlagReference[], feature: Feature | undefined, enabled: boolean, value: FeatureStateValue, environment: Environment, scan: ScanResult, experimentRunning: boolean): UserFlag['reads'] {
  const served = [{ environment: environment.name, source: 'this user', enabled, value }];
  const problems = findMismatches(references, served, { complete: true, variantKeys: feature ? variantKeys(feature) : undefined });
  const unexposed = experimentRunning ? new Set(unexposedReads(references, { wrappers: scan.wrappers ?? [], exposureHook: Boolean(scan.exposureHook) }).map((r) => `${r.file}:${r.line}`)) : new Set<string>();
  return references.map((ref) => {
    const at = `${ref.file}:${ref.line}`;
    const problem = problems.find((m) => m.file === ref.file && m.line === ref.line && m.kind !== 'comparison');
    if (problem) return { at, ok: false, outcome: problem.message };
    if (unexposed.has(at)) return { at, ok: false, outcome: `${ref.method}() shows this user their experiment value without recording an exposure: they're missing from the experiment's results.` };
    let got: string;
    if (ref.expects) {
      const outcome = possibleOutcomes(ref.expects, { enabled, value }, ref.runtime ?? 'js')[0];
      got = outcome === undefined ? `its default${ref.fallback !== undefined ? ` ${JSON.stringify(ref.fallback)}` : ''}` : JSON.stringify(outcome.value);
    } else if (ref.read === 'enabled') {
      got = enabled ? 'enabled' : 'disabled';
    } else {
      got = show(enabled, value);
    }
    const matched = ref.compared?.filter((c) => c.value === value).map((c) => `takes the === ${JSON.stringify(c.value)} branch`);
    return { at, ok: true, outcome: `${ref.method}() gets ${got}${matched && matched.length > 0 ? `, ${matched[0]}` : ''}` };
  });
}

export function renderUser(result: UserExplanation): string {
  const lines = [`What ${result.identifier} gets in ${result.environment}, and what the code does with it:`];
  for (const flag of result.read) {
    const bad = flag.reads.some((r) => !r.ok);
    lines.push('', `${bad ? '✗' : '✓'} ${flag.flag} = ${show(flag.enabled, flag.value)}  (${flag.why})`);
    for (const r of flag.reads) lines.push(`    ${r.ok ? '·' : '✗'} ${r.at}  ${r.outcome}`);
  }
  if (result.read.length === 0) lines.push('', 'None of the flags this user gets is read in this code.');
  if (result.unread > 0) lines.push('', `${result.unread} more flag(s) this user gets aren't read in this code.`);
  return lines.join('\n');
}
