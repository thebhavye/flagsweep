import type { Environment, Feature, FeatureState, FeatureStateValue, LifecycleStage } from '../flagsmith/types.js';
import { optionValue, plainValue } from '../flagsmith/types.js';
import { groupByFlag } from '../scan/index.js';
import type { DynamicReference, FlagReference, ScanResult } from '../scan/types.js';
import { CONTROL, decideWinner, type ExperimentVerdict } from './experiment.js';
import type { ExperimentWithResults, Snapshot } from './snapshot.js';
import { exposureMismatches, unexposedReads } from './exposure.js';
import { findMismatches, servedValues, variantKeys, type Mismatch } from './mismatch.js';
import { formatCount, usageOf, type UsageData } from './usage.js';

export type FlagStatus =
  /** Read in code, doesn't exist in Flagsmith. Always off: a bug. */
  | 'missing'
  /** Read in code, archived in Flagsmith. */
  | 'archived'
  /** Every user gets the same thing and nothing changed for the stale window. Remove it. */
  | 'stale'
  /** An experiment on it has a winner. Ship it and remove the flag. */
  | 'concluded'
  /** In Flagsmith, not in code, and no dynamic reads anywhere. Archive it. */
  | 'unused'
  /** In Flagsmith, not in code, but dynamic reads exist, so it might be read by name at runtime. */
  | 'unverified'
  | 'experimenting'
  | 'permanent'
  | 'live';

export type Severity = 'error' | 'action' | 'info' | 'ok';

export const SEVERITY: Record<FlagStatus, Severity> = {
  missing: 'error',
  archived: 'error',
  stale: 'action',
  concluded: 'action',
  unused: 'action',
  unverified: 'info',
  experimenting: 'ok',
  permanent: 'ok',
  live: 'ok',
};

/** What every user is served today, which the codemod inlines. */
export interface ResolvedState {
  enabled: boolean;
  value: FeatureStateValue;
  /** Set when the value comes from an experiment winner. */
  variant?: string;
}

export interface ExperimentSummary {
  id: number;
  name: string;
  status: ExperimentWithResults['status'];
  environment: string;
  verdict: ExperimentVerdict;
}

export interface FlagReport {
  flag: string;
  status: FlagStatus;
  severity: Severity;
  featureId?: number;
  references: FlagReference[];
  resolved?: ResolvedState;
  lastChanged?: string;
  idleDays?: number;
  /** Flagsmith's own lifecycle stage in the reference environment. */
  lifecycleStage?: LifecycleStage | null;
  experiment?: ExperimentSummary;
  /** Why the flag got this status, in order of importance. */
  reasons: string[];
  /** Must be done before `clean` will remove the flag. */
  blockers: string[];
  /**
   * Places where the code and Flagsmith disagree about the value, so the code
   * silently does something nobody configured. Any of these makes the flag an error.
   */
  mismatches: Mismatch[];
  /** Evaluations in the last 30 days per environment, when fetched (`audit --usage`). */
  usage?: { environment: string; count: number }[];
}

export interface ClassifyOptions {
  now?: Date;
  /** Overrides the project's `stale_flags_limit_days`. */
  staleDays?: number;
  /** Environment names to leave out of the "same for every user" check, e.g. a sandbox. */
  ignoreEnvironments?: string[];
  /** Win probability needed to ship a variant. Default 0.95. */
  threshold?: number;
  srmAlpha?: number;
  /** Flag evaluation counts from Flagsmith's analytics, as runtime evidence. */
  usage?: UsageData;
}

export interface AuditResult {
  project: { id: number; name: string };
  staleDays: number;
  environments: string[];
  flags: FlagReport[];
  dynamic: DynamicReference[];
  scanErrors: ScanResult['errors'];
  /** SDK setup that stops experiments measuring. */
  setup: NonNullable<ScanResult['setup']>;
  warnings: string[];
  counts: Record<FlagStatus, number>;
  /** Flags with at least one mismatch between code and Flagsmith. */
  mismatched: number;
}

const DAY_MS = 86_400_000;

export function classify(scan: ScanResult, snapshot: Snapshot, options: ClassifyOptions = {}): AuditResult {
  const now = options.now ?? snapshot.fetchedAt;
  const staleDays = options.staleDays ?? snapshot.project.stale_flags_limit_days ?? 30;
  const ignored = new Set((options.ignoreEnvironments ?? []).map((n) => n.toLowerCase()));
  const environments = snapshot.environments.filter((e) => !ignored.has(e.name.toLowerCase()));
  const referenceEnvironment = pickReferenceEnvironment(environments);
  const permanentTags = new Set(snapshot.tags.filter((t) => t.is_permanent).map((t) => t.id));

  const warnings: string[] = [];
  if (environments.length === 0) warnings.push('No environments left to check after ignoring; nothing can be classed as stale.');
  if (snapshot.project.use_edge_identities) {
    warnings.push('This project uses Edge identities. Identity overrides live outside the core API and were not checked.');
  }
  if (snapshot.experimentsUnavailable) warnings.push('Experimentation is not enabled on this instance; experiments were not checked.');
  if (scan.dynamic.length > 0) {
    warnings.push(`${scan.dynamic.length} flag read(s) use a name only known at runtime. Flags with no static references are reported as "unverified", not "unused".`);
  }

  const featuresByName = new Map(snapshot.features.map((f) => [f.name, f]));
  const referencesByFlag = groupByFlag(scan.references);
  const flags: FlagReport[] = [];

  // Flags read in code.
  for (const [name, references] of referencesByFlag) {
    const feature = featuresByName.get(name);
    if (!feature) {
      const near = closestName(name, [...featuresByName.keys()]);
      flags.push(report(name, 'missing', references, {
        reasons: [
          `Read in ${plural(references.length, 'place')} but no flag named "${name}" exists in project "${snapshot.project.name}". The SDK treats it as disabled.`,
          ...(near ? [`Did you mean "${near}"?`] : []),
        ],
      }));
      continue;
    }
    if (feature.is_archived) {
      flags.push(report(name, 'archived', references, {
        featureId: feature.id,
        reasons: [`Archived in Flagsmith but still read in ${plural(references.length, 'place')}. Remove the reads or unarchive it.`],
      }));
      continue;
    }
    flags.push(withMismatches(classifyReferenced(feature, references), feature, references));
  }

  // Flags in Flagsmith that nothing reads.
  for (const feature of snapshot.features) {
    if (feature.is_archived || referencesByFlag.has(feature.name)) continue;
    const stage = lifecycleStage(feature.id);
    if (hasPermanentTag(feature)) {
      flags.push(report(feature.name, 'permanent', [], { featureId: feature.id, lifecycleStage: stage, reasons: ['Tagged permanent; not read in this repository.'] }));
    } else if (scan.dynamic.length > 0) {
      flags.push(report(feature.name, 'unverified', [], {
        featureId: feature.id,
        lifecycleStage: stage,
        reasons: ['No static references, but this repository reads some flags by a runtime name, so it may still be used.'],
      }));
    } else {
      flags.push(report(feature.name, 'unused', [], {
        featureId: feature.id,
        lifecycleStage: stage,
        reasons: ['No references in this repository. If no other repository or service reads it, archive it.'],
      }));
    }
  }

  if (options.usage) {
    const usage = options.usage;
    if (usage.reporting.size === 0) {
      warnings.push(`No flag evaluations were recorded in the last ${usage.periodDays} days in the environments checked. Turn on analytics in your SDKs (for example enableAnalytics: true) to add runtime evidence.`);
    }
    for (let i = 0; i < flags.length; i++) flags[i] = withUsage(flags[i]!, usage);
  }

  flags.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.flag.localeCompare(b.flag));
  const counts = Object.fromEntries(Object.keys(SEVERITY).map((s) => [s, 0])) as Record<FlagStatus, number>;
  for (const flag of flags) counts[flag.status]++;

  return {
    project: { id: snapshot.project.id, name: snapshot.project.name },
    staleDays,
    environments: environments.map((e) => e.name),
    flags,
    dynamic: scan.dynamic,
    scanErrors: scan.errors,
    setup: scan.setup ?? [],
    warnings,
    counts,
    mismatched: flags.filter((f) => f.mismatches.length > 0).length,
  };

  // ---- helpers that close over the snapshot ------------------------

  /** Add runtime evidence: what Flagsmith saw evaluated, where it was fetched. */
  function withUsage(flag: FlagReport, usage: UsageData): FlagReport {
    if (flag.featureId === undefined) return flag;
    const used = usageOf(usage, flag.featureId, environments);
    if (used.length === 0) return flag;
    const days = usage.periodDays;
    const total = used.reduce((sum, u) => sum + u.count, 0);
    const where = used.filter((u) => u.count > 0).map((u) => `${u.environment.name}: ${formatCount(u.count)}`).join(', ');
    const base: FlagReport = { ...flag, usage: used.map((u) => ({ environment: u.environment.name, count: u.count })) };

    if (flag.status === 'unused' || flag.status === 'unverified') {
      if (total > 0) {
        return {
          ...base,
          status: 'live',
          severity: SEVERITY.live,
          reasons: [`Not read in this repository, but evaluated ${formatCount(total)} times in the last ${days} days (${where}): another service or repository reads it. Don't archive it.`],
        };
      }
      const reporting = used.filter((u) => u.reporting);
      const silent = used.filter((u) => !u.reporting).map((u) => u.environment.name);
      if (reporting.length === 0) return base;
      const names = reporting.map((u) => u.environment.name).join(', ');
      const unknown = silent.length > 0 ? ` (${silent.join(', ')} report${silent.length === 1 ? 's' : ''} no analytics, so ${silent.length === 1 ? "it isn't" : "they aren't"} covered)` : '';
      if (flag.status === 'unused') {
        return { ...base, reasons: [...flag.reasons, `Evaluated 0 times in the last ${days} days in ${names}, where other flags are evaluated${unknown}.`] };
      }
      // Upgrading "unverified" to "unused" needs every environment to vouch for it.
      if (silent.length === 0) {
        return {
          ...base,
          status: 'unused',
          severity: SEVERITY.unused,
          reasons: [`No static references here, and evaluated 0 times in the last ${days} days in ${names}, so the reads with runtime names don't use it either.`],
        };
      }
      return base;
    }

    const production = referenceEnvironment && used.find((u) => u.environment.id === referenceEnvironment.id);
    if (!production) return base;
    const reasons = [...flag.reasons];
    if (production.count === 0 && production.reporting && flag.references.length > 0) {
      reasons.push(`Read in code, but evaluated 0 times in ${production.environment.name} in the last ${days} days: the code that reads it may never run there.`);
    }
    if (production.count > 0 && flag.mismatches.length > 0) {
      reasons.unshift(`${formatCount(production.count)} evaluations in ${production.environment.name} in the last ${days} days go through these reads.`);
    }
    return { ...base, reasons };
  }

  function withMismatches(flag: FlagReport, feature: Feature, references: FlagReference[]): FlagReport {
    const served = servedValues(feature, environments, snapshot.states);
    const values = findMismatches(references, served, { complete: !snapshot.project.use_edge_identities, variantKeys: variantKeys(feature) });

    // Experiments: reads that show the variant without recording an exposure.
    const exposureOptions = { wrappers: scan.wrappers ?? [], exposureHook: scan.exposureHook ?? false };
    const experiments = snapshot.experiments.filter((e) => e.featureId === feature.id);
    const active = experiments.find((e) => e.status !== 'completed');
    const exposures = active ? exposureMismatches(references, active.name, exposureOptions) : [];
    const reasons = [...flag.reasons];
    if (!active && experiments.length > 0) {
      const missed = unexposedReads(references, exposureOptions);
      if (missed.length > 0) {
        reasons.push(`Its completed experiment didn't count users who saw the variant at ${missed.map((r) => `${r.file}:${r.line}`).join(', ')} (no exposure recorded there).`);
      }
    }

    // Completed experiments still splitting users: seen on Flagsmith 2.294.0,
    // where completing with a rollout decision can leave the rollout's segment
    // override live, so the variant keeps reaching a share of users.
    const leftovers = experiments.filter((e) => e.status === 'completed' && e.experiment_rollout?.enabled
      && e.experiment_rollout.multivariate_feature_state_values.some((v) => v.percentage_allocation > 0));
    const leftoverReasons = leftovers.map((e) => {
      const environment = environments.find((x) => x.id === e.environmentId)?.name ?? `environment ${e.environmentId}`;
      const shares = e.experiment_rollout!.multivariate_feature_state_values.filter((v) => v.percentage_allocation > 0).map((v) => {
        const option = feature.multivariate_options?.find((o) => o.id === v.multivariate_feature_option);
        const value = option ? JSON.stringify(option.string_value ?? option.integer_value ?? option.boolean_value) : `option ${v.multivariate_feature_option}`;
        return `${value} to ${v.percentage_allocation}%`;
      });
      return `Experiment "${e.name}" is completed, but its rollout is still live in ${environment}: Flagsmith still serves ${shares.join(', ')} of users there, whatever the decision was. Remove the "experiment-${e.id}-rollout" segment override in the dashboard, or start the next experiment on the flag (which removes it).`;
    });
    if (leftoverReasons.length > 0) {
      return {
        ...flag,
        reasons: [...leftoverReasons, ...reasons],
        mismatches: [...values, ...exposures],
        severity: 'error',
        blockers: [...flag.blockers, ...leftoverReasons.map(() => 'A completed experiment is still serving its variant; remove its rollout first, so what users get matches the decision.')],
      };
    }

    const mismatches = [...values, ...exposures];
    if (mismatches.length === 0) return { ...flag, reasons };
    const blockers = [...flag.blockers];
    if (values.length > 0) {
      blockers.push(`The code and Flagsmith disagree about this flag's value (${values.length === 1 ? 'see the mismatch' : `${values.length} mismatches`}). Removing it would make today's accidental behaviour permanent; fix the read first, or use --force to keep that behaviour.`);
    }
    if (exposures.length > 0) {
      blockers.push(`Experiment "${active!.name}" doesn't see ${exposures.length === 1 ? 'one place that shows' : `${exposures.length} places that show`} its variant, so its result describes only some of the users in it. Record the exposure there and let it collect data before shipping a winner.`);
    }
    return { ...flag, reasons, mismatches, severity: 'error', blockers };
  }

  function classifyReferenced(feature: Feature, references: FlagReference[]): FlagReport {
    const stage = lifecycleStage(feature.id);
    const base = { featureId: feature.id, lifecycleStage: stage };
    const { lastChanged, idleDays } = changeAge(feature);

    if (hasPermanentTag(feature)) {
      return report(feature.name, 'permanent', references, { ...base, lastChanged, idleDays, reasons: ['Tagged permanent in Flagsmith.'] });
    }

    const experimentReport = classifyExperiment(feature, references, base, lastChanged, idleDays);
    if (experimentReport) return experimentReport;

    const uniformity = checkUniform(feature, references);
    if (!uniformity.uniform) {
      return report(feature.name, 'live', references, { ...base, lastChanged, idleDays, reasons: uniformity.reasons });
    }
    if (idleDays !== undefined && idleDays < staleDays) {
      return report(feature.name, 'live', references, {
        ...base,
        lastChanged,
        idleDays,
        resolved: uniformity.resolved,
        reasons: [`Same for every user, but changed ${days(idleDays)} ago; stale after ${days(staleDays)}.`],
      });
    }
    return report(feature.name, 'stale', references, {
      ...base,
      lastChanged,
      idleDays,
      resolved: uniformity.resolved,
      reasons: [
        `Every user in ${environments.map((e) => e.name).join(', ')} gets ${describe(uniformity.resolved!)}, with no segment or identity overrides.`,
        idleDays === undefined ? 'No change history found.' : `Unchanged for ${days(idleDays)}${staleDays > 0 ? ` (stale after ${days(staleDays)})` : ''}.`,
      ],
      blockers: unionBlockers(references),
    });
  }

  function classifyExperiment(
    feature: Feature,
    references: FlagReference[],
    base: { featureId: number; lifecycleStage: LifecycleStage | null | undefined },
    lastChanged: string | undefined,
    idleDays: number | undefined,
  ): FlagReport | undefined {
    const experiments = snapshot.experiments
      .filter((e) => e.featureId === feature.id)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    if (experiments.length === 0) return undefined;

    const active = experiments.find((e) => e.status !== 'completed');
    const subject = active ?? experiments[0]!;
    const environment = snapshot.environments.find((e) => e.id === subject.environmentId);
    const verdict = decideWinner(subject.results?.payload, { threshold: options.threshold, srmAlpha: options.srmAlpha });
    const summary: ExperimentSummary = {
      id: subject.id,
      name: subject.name,
      status: subject.status,
      environment: environment?.name ?? String(subject.environmentId),
      verdict,
    };
    const common = { ...base, lastChanged, idleDays, experiment: summary };

    if (verdict.kind !== 'winner') {
      const why = verdict.reason;
      if (active) return report(feature.name, 'experimenting', references, { ...common, reasons: [`Experiment "${subject.name}" is ${subject.status}: ${why}.`] });
      return report(feature.name, 'live', references, {
        ...common,
        reasons: [`Experiment "${subject.name}" completed without a clear winner (${why}). Decide which variant to keep.`],
      });
    }

    const resolved = winnerState(feature, subject, verdict.variant);
    if (!resolved) {
      return report(feature.name, 'live', references, {
        ...common,
        reasons: [`Experiment "${subject.name}" picked variant "${verdict.variant}", but no option on the flag has that key.`],
      });
    }
    const blockers = unionBlockers(references);
    if (active) blockers.unshift(`Complete experiment "${subject.name}" in Flagsmith (it is ${subject.status}).`);
    return report(feature.name, 'concluded', references, {
      ...common,
      resolved,
      reasons: [
        `Experiment "${subject.name}" found a winner: "${verdict.variant}" with a ${percent(verdict.chanceToWin)} chance to win` +
          (verdict.lift !== null ? ` (${verdict.lift >= 0 ? '+' : ''}${(verdict.lift * 100).toFixed(1)}% lift).` : '.'),
        `Removing the flag serves ${describe(resolved)} to everyone.`,
      ],
      blockers,
    });
  }

  function winnerState(feature: Feature, experiment: ExperimentWithResults, variant: string): ResolvedState | undefined {
    const states = (snapshot.states.get(experiment.environmentId) ?? []).filter((s) => s.feature === feature.id);
    const envState = states.find(isEnvironmentDefault);
    const enabled = envState?.enabled ?? true;
    if (variant === CONTROL) return { enabled, value: plainValue(envState?.feature_state_value), variant };
    const option = feature.multivariate_options.find((o) => o.key === variant);
    return option ? { enabled, value: optionValue(option), variant } : undefined;
  }

  /**
   * Whether every user in every checked environment gets the same result
   * for the parts of the flag the code reads. Overrides are counted from the
   * feature states and from Flagsmith's own per-environment counts, and the
   * larger wins, so one source missing an override can't hide it.
   */
  function checkUniform(feature: Feature, references: FlagReference[]): { uniform: boolean; resolved?: ResolvedState; reasons: string[] } {
    const readsEnabled = references.some((r) => r.read !== 'value');
    const readsValue = references.some((r) => r.read !== 'enabled');
    const reasons: string[] = [];
    const seen = new Map<string, { state: ResolvedState; environments: string[] }>();

    for (const environment of environments) {
      const states = (snapshot.states.get(environment.id) ?? []).filter((s) => s.feature === feature.id);
      const envState = states.find(isEnvironmentDefault);
      if (!envState) {
        reasons.push(`No state found in ${environment.name}.`);
        continue;
      }
      const reported = snapshot.counts.get(environment.id)?.get(feature.id);
      const segments = Math.max(states.filter((s) => s.feature_segment !== null).length, reported?.segment ?? 0);
      const identities = Math.max(states.filter((s) => s.identity !== null).length, reported?.identity ?? 0);
      const split = envState.multivariate_feature_state_values.filter((v) => v.percentage_allocation > 0);

      if (segments > 0) reasons.push(`${plural(segments, 'segment override')} in ${environment.name}.`);
      if (identities > 0) reasons.push(`${plural(identities, 'identity override')} in ${environment.name}.`);
      if (split.length > 0 && readsValue) {
        reasons.push(`Multivariate split in ${environment.name} (${split.map((v) => `${v.percentage_allocation}%`).join(' / ')}).`);
      }

      const state: ResolvedState = { enabled: envState.enabled, value: plainValue(envState.feature_state_value) };
      const key = JSON.stringify([readsEnabled ? state.enabled : null, readsValue ? state.value : null]);
      const entry = seen.get(key) ?? { state, environments: [] };
      entry.environments.push(environment.name);
      seen.set(key, entry);
    }

    if (seen.size > 1) {
      reasons.unshift(`Differs between environments: ${[...seen.values()].map((e) => `${e.environments.join(', ')} → ${describe(e.state)}`).join('; ')}.`);
    }
    const resolved = seen.size === 1 ? [...seen.values()][0]!.state : undefined;
    return { uniform: reasons.length === 0 && resolved !== undefined, resolved, reasons };
  }

  function changeAge(feature: Feature): { lastChanged?: string; idleDays?: number } {
    let latest = Number.NEGATIVE_INFINITY;
    for (const environment of environments) {
      for (const state of snapshot.states.get(environment.id) ?? []) {
        if (state.feature !== feature.id) continue;
        latest = Math.max(latest, Date.parse(state.updated_at), Date.parse(state.live_from ?? state.updated_at));
      }
    }
    if (feature.last_modified_in_any_environment) latest = Math.max(latest, Date.parse(feature.last_modified_in_any_environment));
    if (!Number.isFinite(latest)) latest = Date.parse(feature.created_date);
    if (!Number.isFinite(latest)) return {};
    return { lastChanged: new Date(latest).toISOString(), idleDays: Math.max(0, Math.floor((now.getTime() - latest) / DAY_MS)) };
  }

  function lifecycleStage(featureId: number): LifecycleStage | null | undefined {
    return referenceEnvironment ? snapshot.counts.get(referenceEnvironment.id)?.get(featureId)?.lifecycleStage : undefined;
  }

  function hasPermanentTag(feature: Feature): boolean {
    return feature.tags.some((id) => permanentTags.has(id));
  }
}

function report(flag: string, status: FlagStatus, references: FlagReference[], rest: Partial<FlagReport>): FlagReport {
  return { flag, status, severity: SEVERITY[status], references, reasons: [], blockers: [], mismatches: [], ...rest };
}

function isEnvironmentDefault(state: FeatureState): boolean {
  return state.identity === null && state.feature_segment === null;
}

/** A read whose name could be one of several flags can't be inlined. */
function unionBlockers(references: FlagReference[]): string[] {
  return references
    .filter((r) => r.resolution === 'union')
    .map((r) => `${r.file}:${r.line} reads this flag through a name that can also be another flag; rewrite it by hand.`);
}

/** The production-like environment whose lifecycle stage is reported. */
function pickReferenceEnvironment(environments: Environment[]): Environment | undefined {
  return environments.find((e) => /^prod(uction)?$/i.test(e.name))
    ?? environments.find((e) => /prod/i.test(e.name))
    ?? environments[environments.length - 1];
}

export function describe(state: ResolvedState): string {
  if (!state.enabled) return 'disabled';
  return state.value === null || state.value === '' ? 'enabled' : `enabled with value ${JSON.stringify(state.value)}`;
}

/**
 * A probability as a percentage, rounded down so near-certain results never
 * read as certain: 0.99971 → "99.97%", not "100.0%".
 */
export function percent(p: number): string {
  const digits = p >= 0.99 ? 2 : 1;
  const factor = 10 ** digits;
  const value = Math.floor(p * 100 * factor) / factor;
  return `${Math.min(value, 100 - 1 / factor).toFixed(digits)}%`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function severityRank(severity: Severity): number {
  return { error: 0, action: 1, info: 2, ok: 3 }[severity];
}

/** Suggest a near-identical existing name for a probable typo. */
function closestName(name: string, candidates: string[]): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const distance = levenshtein(name.toLowerCase(), candidate.toLowerCase());
    if (distance <= Math.max(2, Math.floor(name.length / 5)) && (!best || distance < best.distance)) best = { name: candidate, distance };
  }
  return best?.name;
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}

function days(n: number): string {
  return n === 1 ? '1 day' : `${n} days`;
}
