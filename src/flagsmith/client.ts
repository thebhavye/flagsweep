import type {
  CodeReferencesScan,
  EnvironmentWebhook,
  Environment,
  Experiment,
  ExperimentResults,
  Feature,
  FeatureState,
  FeatureStateValue,
  MultivariateOption,
  Segment,
  Paginated,
  Project,
  Tag,
} from './types.js';

export type FlagsmithAuth =
  /** Organisation master API key: `Authorization: Api-Key <key>`. Use in CI. */
  | { kind: 'api-key'; key: string }
  /** Personal user token: `Authorization: Token <token>`. */
  | { kind: 'token'; token: string };

export interface FlagsmithClientOptions {
  /** Base URL of the API, for example `http://localhost:8000/api/v1`. */
  apiUrl: string;
  auth: FlagsmithAuth;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number;
  /** Retries for 429, 502, 503, 504 and network errors. Default 4. */
  maxRetries?: number;
  /** Injected for tests. */
  fetch?: typeof fetch;
  /** Injected for tests so backoff doesn't slow them down. */
  sleep?: (ms: number) => Promise<void>;
}

export class FlagsmithApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${method} ${path} failed with ${status}: ${truncate(body, 500)}`);
    this.name = 'FlagsmithApiError';
  }
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const PAGE_SIZE = 100;

/**
 * Typed client for the parts of the Flagsmith Management API Flagsweep uses.
 *
 * Pagination is driven by page number, not by following `next`: a
 * self-hosted instance builds `next` from FLAGSMITH_DOMAIN, which is often
 * wrong behind a proxy.
 */
export class FlagsmithClient {
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: FlagsmithClientOptions) {
    this.apiUrl = normaliseApiUrl(options.apiUrl);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // ---- projects and environments -------------------------------------

  listProjects(): Promise<Project[]> {
    // This endpoint isn't paginated.
    return this.request<Project[]>('GET', '/projects/');
  }

  getProject(projectId: number): Promise<Project> {
    return this.request<Project>('GET', `/projects/${projectId}/`);
  }

  listEnvironments(projectId: number): Promise<Environment[]> {
    return this.paginate<Environment>('/environments/', { project: projectId });
  }

  // ---- features ------------------------------------------------------

  /** All features, archived ones included, so a reference to an archived flag is caught. */
  listFeatures(projectId: number, query: { environment?: number } = {}): Promise<Feature[]> {
    return this.paginate<Feature>(`/projects/${projectId}/features/`, query);
  }

  createFeature(projectId: number, feature: { name: string; default_enabled: boolean; initial_value?: string; description?: string | null }): Promise<Feature> {
    return this.request<Feature>('POST', `/projects/${projectId}/features/`, feature);
  }

  listMultivariateOptions(projectId: number, featureId: number): Promise<MultivariateOption[]> {
    return this.paginate<MultivariateOption>(`/projects/${projectId}/features/${featureId}/mv-options/`);
  }

  createMultivariateOption(projectId: number, featureId: number, option: { type: 'unicode'; string_value: string; key: string; default_percentage_allocation: number }): Promise<MultivariateOption> {
    return this.request<MultivariateOption>('POST', `/projects/${projectId}/features/${featureId}/mv-options/`, { feature: featureId, ...option });
  }

  updateFeature(projectId: number, featureId: number, patch: Partial<Pick<Feature, 'tags' | 'is_archived' | 'description'>>): Promise<Feature> {
    return this.request<Feature>('PATCH', `/projects/${projectId}/features/${featureId}/`, patch);
  }

  /**
   * Every feature state in an environment: the environment default, segment
   * overrides (`feature_segment` set) and identity overrides (`identity` set).
   *
   * Uses `/features/featurestates/?environment=<id>`, not
   * `/environments/<key>/featurestates/`: verified against a live instance,
   * the latter omits segment overrides and only returns identity overrides
   * with `anyIdentity`, so a flag would look uniform when it isn't.
   */
  listAllFeatureStates(environmentId: number): Promise<FeatureState[]> {
    return this.paginate<FeatureState>('/features/featurestates/', { environment: environmentId });
  }

  /** Set an environment-default feature state (no versioning v2). */
  updateFeatureState(environmentKey: string, stateId: number, patch: { enabled: boolean; feature_state_value: FeatureStateValue }): Promise<FeatureState> {
    return this.request<FeatureState>('PATCH', `/environments/${encodeURIComponent(environmentKey)}/featurestates/${stateId}/`, patch);
  }

  // ---- analytics -----------------------------------------------------

  /**
   * Daily evaluation counts for one flag in one environment, from SDKs with
   * analytics enabled. Flagsmith rolls raw evaluations into these hourly,
   * and limits this endpoint to 5 requests a minute (InfluxQueryThrottle).
   */
  getEvaluationData(projectId: number, featureId: number, environmentId: number, periodDays = 30): Promise<{ day: string; count: number }[]> {
    return this.request('GET', `/projects/${projectId}/features/${featureId}/evaluation-data/`, undefined, { environment_id: environmentId, period: periodDays });
  }

  // ---- webhooks ------------------------------------------------------

  listWebhooks(environmentKey: string): Promise<EnvironmentWebhook[]> {
    return this.paginate<EnvironmentWebhook>(`/environments/${encodeURIComponent(environmentKey)}/webhooks/`);
  }

  createWebhook(environmentKey: string, webhook: { url: string; enabled: boolean; secret?: string }): Promise<EnvironmentWebhook> {
    return this.request<EnvironmentWebhook>('POST', `/environments/${encodeURIComponent(environmentKey)}/webhooks/`, webhook);
  }

  updateWebhook(environmentKey: string, id: number, webhook: { url: string; enabled: boolean; secret?: string }): Promise<EnvironmentWebhook> {
    return this.request<EnvironmentWebhook>('PUT', `/environments/${encodeURIComponent(environmentKey)}/webhooks/${id}/`, webhook);
  }

  deleteWebhook(environmentKey: string, id: number): Promise<unknown> {
    return this.request('DELETE', `/environments/${encodeURIComponent(environmentKey)}/webhooks/${id}/`);
  }

  // ---- tags ----------------------------------------------------------

  async listTags(projectId: number): Promise<Tag[]> {
    return this.paginate<Tag>(`/projects/${projectId}/tags/`);
  }

  createTag(projectId: number, tag: { label: string; color: string; description?: string; is_permanent?: boolean }): Promise<Tag> {
    return this.request<Tag>('POST', `/projects/${projectId}/tags/`, tag);
  }

  // ---- segments ------------------------------------------------------

  listSegments(projectId: number): Promise<{ id: number; name: string }[]> {
    return this.paginate<{ id: number; name: string }>(`/projects/${projectId}/segments/`);
  }

  /** Segments including feature-specific ones, with their rules. */
  listSegmentsWithRules(projectId: number): Promise<Segment[]> {
    return this.paginate<Segment>(`/projects/${projectId}/segments/`, { include_feature_specific: true });
  }

  createSegment(projectId: number, segment: Omit<Segment, 'id'>): Promise<Segment> {
    return this.request<Segment>('POST', `/projects/${projectId}/segments/`, { ...segment, project: projectId });
  }

  updateSegment(projectId: number, id: number, segment: Omit<Segment, 'id'>): Promise<Segment> {
    return this.request<Segment>('PUT', `/projects/${projectId}/segments/${id}/`, { ...segment, project: projectId });
  }

  deleteSegment(projectId: number, id: number): Promise<unknown> {
    return this.request('DELETE', `/projects/${projectId}/segments/${id}/`);
  }

  /** Segment overrides of one feature in one environment: which segment each serves. */
  listFeatureSegments(environmentId: number, featureId: number): Promise<{ id: number; segment: number; priority: number | null }[]> {
    return this.paginate('/features/feature-segments/', { environment: environmentId, feature: featureId });
  }

  /** Serve `enabled` to a segment in an environment: the segment override, in one call. */
  createSegmentOverride(environmentKey: string, featureId: number, segmentId: number, enabled: boolean): Promise<FeatureState> {
    return this.request<FeatureState>('POST', `/environments/${encodeURIComponent(environmentKey)}/features/${featureId}/create-segment-override/`, {
      feature_segment: { segment: segmentId },
      enabled,
      feature_state_value: { type: 'unicode', string_value: '' },
    });
  }

  /** The segment a segment override's `feature_segment` points at. */
  getFeatureSegment(id: number): Promise<{ id: number; segment: number; priority: number | null }> {
    return this.request('GET', `/features/feature-segments/${id}/`);
  }

  // ---- experiments ---------------------------------------------------

  listExperiments(environmentKey: string): Promise<Experiment[]> {
    return this.paginate<Experiment>(`/environments/${encodeURIComponent(environmentKey)}/experiments/`);
  }

  listExperimentMetrics(environmentKey: string): Promise<{ id: number; name: string; definition?: { event?: string } }[]> {
    return this.paginate(`/environments/${encodeURIComponent(environmentKey)}/experiment-metrics/`);
  }

  createExperimentMetric(environmentKey: string, metric: { name: string; aggregation: 'occurrence'; direction: 'up' | 'down'; definition: { version: 1; event: string } }): Promise<{ id: number; name: string }> {
    return this.request('POST', `/environments/${encodeURIComponent(environmentKey)}/experiment-metrics/`, metric);
  }

  /** Where the environment's events are stored; experiments need one. */
  listWarehouseConnections(environmentKey: string): Promise<{ id: number }[]> {
    return this.paginate(`/environments/${encodeURIComponent(environmentKey)}/warehouse-connections/`);
  }

  /** Store events in Flagsmith's own database (self-hosted). */
  createWarehouseConnection(environmentKey: string): Promise<{ id: number }> {
    return this.request('POST', `/environments/${encodeURIComponent(environmentKey)}/warehouse-connections/`, {
      warehouse_type: 'postgres', name: 'Flagsmith database', config: { source: 'flagsmith_database' },
    });
  }

  createExperiment(environmentKey: string, experiment: Record<string, unknown>): Promise<Experiment> {
    return this.request<Experiment>('POST', `/environments/${encodeURIComponent(environmentKey)}/experiments/`, experiment);
  }

  /**
   * The flags an SDK gets for an identity, from the SDK API (authenticated by
   * the environment key, not the management key). `transient` evaluates
   * without storing the identity or its traits.
   */
  async identityFlags(environmentKey: string, identifier: string, traits: Record<string, string | number | boolean> = {}): Promise<{ feature: { id: number; name: string }; enabled: boolean; feature_state_value: FeatureStateValue }[]> {
    const response = await this.fetchImpl(`${this.apiUrl}/identities/`, {
      method: 'POST',
      headers: { 'X-Environment-Key': environmentKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, transient: true, traits: Object.entries(traits).map(([trait_key, trait_value]) => ({ trait_key, trait_value })) }),
    });
    const text = await response.text();
    if (!response.ok) throw new FlagsmithApiError('POST', '/identities/', response.status, text);
    return (JSON.parse(text) as { flags: { feature: { id: number; name: string }; enabled: boolean; feature_state_value: FeatureStateValue }[] }).flags;
  }

  /** Identities in an environment whose identifier matches. */
  findIdentities(environmentKey: string, identifier: string): Promise<{ id: number; identifier: string }[]> {
    return this.paginate(`/environments/${encodeURIComponent(environmentKey)}/identities/`, { q: identifier });
  }

  /** Set the environment default's variant weights (what the Flagsmith CLI's `flag update --weight` sends). */
  async setVariantWeights(environmentKey: string, featureId: number, weights: { id: number; weight: number }[]): Promise<void> {
    const url = `${this.apiUrl.replace(/\/v1$/, '/__future__')}/environments/${encodeURIComponent(environmentKey)}/features/${featureId}/`;
    const auth = this.options.auth.kind === 'api-key' ? `Api-Key ${this.options.auth.key}` : `Token ${this.options.auth.token}`;
    const response = await this.fetchImpl(url, { method: 'PATCH', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ environment_default: { variants: weights } }) });
    if (!response.ok) throw new FlagsmithApiError('PATCH', url, response.status, await response.text());
  }

  /** Change a running experiment's rollout: who's in it and the variant weights. */
  setExperimentRollout(environmentKey: string, experimentId: number, rollout: Record<string, unknown>): Promise<Experiment> {
    return this.request<Experiment>('PATCH', `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/rollout/`, rollout);
  }

  completeExperiment(environmentKey: string, experimentId: number, decision: { rollout_decision: 'control' | 'variant' | 'disable'; rollout_variant?: number }): Promise<Experiment> {
    return this.request<Experiment>('POST', `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/complete/`, decision);
  }

  /** One experiment, with `experiment_rollout`, which the list leaves out. */
  getExperiment(environmentKey: string, experimentId: number): Promise<Experiment> {
    return this.request<Experiment>('GET', `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/`);
  }

  startExperiment(environmentKey: string, experimentId: number): Promise<Experiment> {
    return this.request<Experiment>('POST', `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/start/`);
  }

  /** Ask Flagsmith to recalculate results (it allows one every 5 minutes; 429 otherwise). */
  refreshExperimentResults(environmentKey: string, experimentId: number): Promise<unknown> {
    return this.request('POST', `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/results/refresh/`);
  }

  async getExperimentResults(environmentKey: string, experimentId: number): Promise<ExperimentResults | null> {
    const body = await this.request<{ results: ExperimentResults | null }>(
      'GET',
      `/environments/${encodeURIComponent(environmentKey)}/experiments/${experimentId}/results/`,
    );
    return body.results;
  }

  // ---- code references -----------------------------------------------

  /**
   * Record a scan. Flagsmith treats a flag absent from the latest scan of a
   * repository as having no references there, so an empty list is a valid
   * scan that clears them.
   */
  submitCodeReferences(projectId: number, scan: CodeReferencesScan): Promise<unknown> {
    return this.request('POST', `/projects/${projectId}/code-references/`, {
      vcs_provider: 'github',
      ...scan,
    });
  }

  // ---- transport -----------------------------------------------------

  async paginate<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const body = await this.request<Paginated<T> | T[]>('GET', path, undefined, {
        ...query,
        page,
        page_size: PAGE_SIZE,
      });
      // Some list endpoints ignore pagination and return a bare array.
      if (Array.isArray(body)) return body;
      items.push(...body.results);
      if (!body.next || body.results.length === 0 || items.length >= body.count) return items;
    }
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    query: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    const url = new URL(this.apiUrl + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: this.options.auth.kind === 'api-key'
        ? `Api-Key ${this.options.auth.key}`
        : `Token ${this.options.auth.token}`,
      'User-Agent': 'flagsweep',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    // Only idempotent requests are retried after a network error: a POST may
    // have reached the server before the connection dropped.
    const idempotent = method !== 'POST';

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (idempotent && attempt < this.maxRetries) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw new Error(`${method} ${path} failed: ${(error as Error).message}`, { cause: error });
      }

      if (RETRYABLE_STATUS.has(response.status) && attempt < this.maxRetries && (idempotent || response.status === 429)) {
        await response.body?.cancel();
        await this.sleep(retryAfterMs(response) ?? backoffMs(attempt));
        continue;
      }

      const text = await response.text();
      if (!response.ok) throw new FlagsmithApiError(method, path, response.status, text);
      if (text === '') return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new FlagsmithApiError(method, path, response.status, `invalid JSON: ${text}`);
      }
    }
  }
}

/** Accept `http://host`, `http://host/api` or `http://host/api/v1`, with or without a trailing slash. */
export function normaliseApiUrl(input: string): string {
  let url = input.trim().replace(/\/+$/, '');
  if (!/\/api\/v1$/.test(url)) url = url.replace(/\/api$/, '') + '/api/v1';
  return url;
}

function backoffMs(attempt: number): number {
  const base = 250 * 2 ** attempt;
  return base + Math.floor(Math.random() * base * 0.25);
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 60_000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.min(date - Date.now(), 60_000));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
