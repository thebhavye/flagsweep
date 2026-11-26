import type { FlagsmithClient } from '../flagsmith/client.js';
import { FlagsmithApiError } from '../flagsmith/client.js';
import type { Environment, Experiment, ExperimentResults, Feature, FeatureState, Project, Tag } from '../flagsmith/types.js';

/** Per-environment override counts as Flagsmith itself reports them. */
export interface OverrideCounts {
  segment: number | null;
  identity: number | null;
  lifecycleStage: Feature['lifecycle_stage'];
}

export interface ExperimentWithResults extends Experiment {
  environmentId: number;
  featureId: number;
  results: ExperimentResults | null;
}

/** Everything the classifier needs, fetched once. Plain data, so tests can build one by hand. */
export interface Snapshot {
  project: Project;
  environments: Environment[];
  features: Feature[];
  tags: Tag[];
  /** environment id → every feature state in it (default, segment and identity level) */
  states: Map<number, FeatureState[]>;
  /** environment id → feature id → counts */
  counts: Map<number, Map<number, OverrideCounts>>;
  experiments: ExperimentWithResults[];
  /** Experimentation isn't enabled on the instance, so experiments couldn't be read. */
  experimentsUnavailable: boolean;
  fetchedAt: Date;
}

export async function fetchSnapshot(client: FlagsmithClient, projectId: number): Promise<Snapshot> {
  const [project, environments, features, tags] = await Promise.all([
    client.getProject(projectId),
    client.listEnvironments(projectId),
    client.listFeatures(projectId),
    client.listTags(projectId),
  ]);

  const states = new Map<number, FeatureState[]>();
  const counts = new Map<number, Map<number, OverrideCounts>>();
  const experiments: ExperimentWithResults[] = [];
  let experimentsUnavailable = false;

  // Environments one at a time keeps the request rate polite for the API's rate limit.
  for (const environment of environments) {
    const [environmentStates, environmentFeatures] = await Promise.all([
      client.listAllFeatureStates(environment.id),
      client.listFeatures(projectId, { environment: environment.id }),
    ]);
    states.set(environment.id, environmentStates.filter((s) => s.deleted_at === null || s.deleted_at === undefined));
    counts.set(
      environment.id,
      new Map(environmentFeatures.map((f) => [f.id, {
        segment: f.num_segment_overrides ?? null,
        identity: f.num_identity_overrides ?? null,
        lifecycleStage: f.lifecycle_stage ?? null,
      }])),
    );

    let list: Experiment[] = [];
    try {
      list = await client.listExperiments(environment.api_key);
    } catch (error) {
      // 404 when the instance runs without EXPERIMENTATION_ENABLED.
      if (error instanceof FlagsmithApiError && (error.status === 404 || error.status === 403)) {
        experimentsUnavailable = true;
        continue;
      }
      throw error;
    }
    for (const experiment of list) {
      const featureId = typeof experiment.feature === 'number' ? experiment.feature : experiment.feature.id;
      const results = experiment.started_at ? await client.getExperimentResults(environment.api_key, experiment.id) : null;
      // The list leaves out `experiment_rollout`; a completed experiment that
      // still has one is still splitting users (see classify), so fetch it.
      const rollout = experiment.status === 'completed'
        ? (await client.getExperiment(environment.api_key, experiment.id).catch(() => undefined))?.experiment_rollout
        : undefined;
      experiments.push({ ...experiment, environmentId: environment.id, featureId, results, ...(rollout !== undefined ? { experiment_rollout: rollout } : {}) });
    }
  }

  return { project, environments, features, tags, states, counts, experiments, experimentsUnavailable, fetchedAt: new Date() };
}
