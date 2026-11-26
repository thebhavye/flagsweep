import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature, FeatureState, FeatureStateValue, Project } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import type { FlagReference } from '../scan/types.js';
import { evaluateChange, type FlagUpdatedEvent, type Verdict } from './evaluate.js';

export interface FlagState {
  project: Project;
  environments: Environment[];
  feature: Feature;
  /** environment id → this feature's states (default, segment and identity level) */
  states: Map<number, FeatureState[]>;
}

/** One flag as Flagsmith has it now, in every environment not ignored. */
export async function fetchFlagState(client: FlagsmithClient, projectId: number, name: string, ignoreEnvironments: string[] = []): Promise<FlagState | undefined> {
  const [project, environments, features] = await Promise.all([
    client.getProject(projectId),
    client.listEnvironments(projectId),
    client.listFeatures(projectId),
  ]);
  const feature = features.find((f) => f.name === name);
  if (!feature) return undefined;
  const ignored = new Set(ignoreEnvironments.map((n) => n.toLowerCase()));
  const checked = environments.filter((e) => !ignored.has(e.name.toLowerCase()));
  const states = new Map<number, FeatureState[]>();
  for (const environment of checked) {
    states.set(environment.id, (await client.listAllFeatureStates(environment.id)).filter((s) => s.feature === feature.id && !s.deleted_at));
  }
  return { project, environments: checked, feature, states };
}

/**
 * What setting an environment's value would do to the code, before anyone
 * saves it: the guard's before/after comparison, run on a change that
 * hasn't happened.
 */
export function previewChange(
  references: FlagReference[],
  flag: FlagState,
  change: { environment: Environment; enabled: boolean; value: FeatureStateValue; target?: PreviewTarget },
): Verdict {
  const { feature, environments, states } = flag;
  const existing = states.get(change.environment.id) ?? [];
  const target = change.target ?? { kind: 'default' };
  const current = target.kind === 'state' ? existing.find((s) => s.id === target.stateId)
    : target.kind === 'default' ? existing.find((s) => s.identity === null && s.feature_segment === null)
    : undefined;
  if (target.kind !== 'new-segment' && !current) {
    throw new Error(target.kind === 'state'
      ? `Feature state ${target.stateId} isn't one of "${feature.name}"'s states in ${change.environment.name}.`
      : `"${feature.name}" has no state in ${change.environment.name}.`);
  }

  const changed = new Map(states);
  if (current) {
    changed.set(change.environment.id, existing.map((s) => (s === current
      ? { ...s, enabled: change.enabled, feature_state_value: change.value, multivariate_feature_state_values: s.multivariate_feature_state_values }
      : s)));
  } else {
    // A new segment override: one more state that some users are served.
    const added: FeatureState = {
      id: -1, uuid: '', feature: feature.id, environment: change.environment.id, identity: null, feature_segment: -1,
      enabled: change.enabled, feature_state_value: change.value, multivariate_feature_state_values: [],
      created_at: '', updated_at: '', live_from: null, deleted_at: null,
    };
    changed.set(change.environment.id, [...existing, added]);
  }

  const segmentName = target.kind === 'new-segment' || target.kind === 'state' ? target.segmentName : undefined;
  const segmented = target.kind === 'new-segment' || (current?.feature_segment ?? null) !== null;
  const side = (enabled: boolean, value: FeatureStateValue) => ({
    feature: { id: feature.id, name: feature.name },
    environment: { id: change.environment.id, name: change.environment.name },
    identity: current?.identity ?? null,
    identity_identifier: null,
    feature_segment: segmented ? { segment: { id: target.kind === 'new-segment' ? target.segmentId : -1, name: segmentName ?? 'a segment' } } : null,
    enabled,
    feature_state_value: value,
  });
  const event: FlagUpdatedEvent = {
    event_type: 'FLAG_UPDATED',
    data: {
      new_state: side(change.enabled, change.value),
      previous_state: current ? side(current.enabled, plainValue(current.feature_state_value)) : null,
    },
  };
  return evaluateChange(event, references, feature, environments, changed, { complete: !flag.project.use_edge_identities });
}

/** Which state a previewed change writes: the environment default (the dashboard's main value), a given state, or a new segment override. */
export type PreviewTarget =
  | { kind: 'default' }
  | { kind: 'state'; stateId: number; segmentName?: string }
  | { kind: 'new-segment'; segmentId: number; segmentName?: string };
