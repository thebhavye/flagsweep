import type { ExperimentWithResults, OverrideCounts, Snapshot } from '../src/analyze/snapshot.js';
import type { Environment, Feature, FeatureState, MultivariateOption, ResultsPayload } from '../src/flagsmith/types.js';
import type { FlagReference, ScanResult } from '../src/scan/types.js';

export const NOW = new Date('2026-06-01T00:00:00Z');
export const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

let nextId = 1000;

/** Fluent builder for a Flagsmith snapshot, so each test states only what matters to it. */
export class SnapshotBuilder {
  readonly environments: Environment[] = [
    { id: 1, name: 'Development', api_key: 'dev', project: 1 },
    { id: 2, name: 'Production', api_key: 'prod', project: 1 },
  ];
  readonly features: Feature[] = [];
  readonly states = new Map<number, FeatureState[]>([[1, []], [2, []]]);
  readonly counts = new Map<number, Map<number, OverrideCounts>>([[1, new Map()], [2, new Map()]]);
  readonly experiments: ExperimentWithResults[] = [];
  tags: Snapshot['tags'] = [{ id: 7, uuid: 't', label: 'permanent', color: '#000', description: null, project: 1, is_permanent: true, is_system_tag: false, type: 'NONE' }];
  staleDays = 30;

  feature(name: string, init: Partial<Feature> = {}): Feature {
    const feature: Feature = {
      id: nextId++, uuid: name, name, type: 'STANDARD', default_enabled: true, initial_value: null,
      created_date: daysAgo(400), description: null, tags: [], multivariate_options: [], is_archived: false, project: 1,
      ...init,
    };
    this.features.push(feature);
    return feature;
  }

  /** Set the environment-default state of a feature in one environment. */
  state(feature: Feature, environmentId: number, init: Partial<FeatureState> & { value?: FeatureState['feature_state_value'] } = {}): this {
    const { value, ...rest } = init;
    this.states.get(environmentId)!.push({
      id: nextId++, uuid: 's', feature: feature.id, environment: environmentId, identity: null, feature_segment: null,
      enabled: true, feature_state_value: value ?? null, multivariate_feature_state_values: [],
      created_at: daysAgo(200), updated_at: daysAgo(200), live_from: daysAgo(200), deleted_at: null,
      ...rest,
    });
    return this;
  }

  /** Same state in every environment. */
  everywhere(feature: Feature, init: Partial<FeatureState> & { value?: FeatureState['feature_state_value'] } = {}): this {
    for (const env of this.environments) this.state(feature, env.id, init);
    return this;
  }

  segmentOverride(feature: Feature, environmentId: number, updatedDaysAgo = 200): this {
    return this.state(feature, environmentId, { feature_segment: nextId++, enabled: false, updated_at: daysAgo(updatedDaysAgo) });
  }

  reportedCounts(feature: Feature, environmentId: number, counts: Partial<OverrideCounts>): this {
    this.counts.get(environmentId)!.set(feature.id, { segment: 0, identity: 0, lifecycleStage: 'live', ...counts });
    return this;
  }

  experiment(feature: Feature, status: ExperimentWithResults['status'], payload: ResultsPayload | null, environmentId = 2): this {
    this.experiments.push({
      id: nextId++, name: `${feature.name} test`, hypothesis: 'h', status, feature: feature.id, featureId: feature.id,
      environmentId, created_at: daysAgo(60), updated_at: daysAgo(5), started_at: daysAgo(50),
      ended_at: status === 'completed' ? daysAgo(5) : null,
      results: payload ? { as_of: daysAgo(5), last_error_at: null, refresh_requested_at: null, payload, is_final: status === 'completed' } : null,
    });
    return this;
  }

  build(): Snapshot {
    return {
      project: { id: 1, uuid: 'p', name: 'Shop', organisation: 1, stale_flags_limit_days: this.staleDays },
      environments: this.environments,
      features: this.features,
      tags: this.tags,
      states: this.states,
      counts: this.counts,
      experiments: this.experiments,
      experimentsUnavailable: false,
      fetchedAt: NOW,
    };
  }
}

export function option(key: string, value: string): MultivariateOption {
  return {
    id: nextId++, uuid: key, type: 'unicode', string_value: value, integer_value: null, boolean_value: null,
    default_percentage_allocation: 0, key,
  };
}

export function ref(flag: string, init: Partial<FlagReference> = {}): FlagReference {
  return {
    flag, file: 'src/app.ts', line: 1, column: 1, language: 'typescript', method: 'hasFeature', read: 'enabled',
    resolution: 'literal', snippet: '', ...init,
  };
}

export function scanOf(references: FlagReference[], dynamic: ScanResult['dynamic'] = []): ScanResult {
  return { root: '/repo', files: 1, references, dynamic, errors: [] };
}

/** One metric, control vs the given treatments' chance to win. */
export function results(chances: Record<string, number | null>, srm: number | null = 0.5): ResultsPayload {
  return {
    srm_p_value: srm,
    metrics: [{
      metric_id: 1,
      variants: {},
      inference: Object.fromEntries(Object.entries(chances).map(([k, c]) => [k, c === null ? null : { lift: c - 0.5, ci_low: 0, ci_high: 0, chance_to_win: c }])),
    }],
  };
}
