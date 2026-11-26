// Shapes of the Flagsmith Management API responses Flagsweep reads.
// Taken from the OpenAPI spec served by a self-hosted instance at
// /api/v1/swagger.json and from the server source. Only the fields
// Flagsweep uses are typed.

export interface Paginated<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export interface Project {
  id: number;
  uuid: string;
  name: string;
  organisation: number;
  /** Days without modification before a flag counts as stale. Default 30. */
  stale_flags_limit_days: number;
  /** Edge projects keep identity overrides outside the core API. */
  use_edge_identities?: boolean;
}

export interface Environment {
  id: number;
  name: string;
  api_key: string;
  project: number;
  use_v2_feature_versioning?: boolean;
}

export interface MultivariateOption {
  id: number;
  uuid: string;
  type: 'unicode' | 'int' | 'bool' | '' | null;
  integer_value: number | null;
  string_value: string | null;
  boolean_value: boolean | null;
  default_percentage_allocation: number;
  /** Variant key used by experiments. Null when created without one. */
  key: string | null;
}

export type LifecycleStage =
  | 'new'
  | 'live'
  | 'stale'
  | 'permanent'
  | 'needs_monitoring'
  | 'to_remove';

export interface Feature {
  id: number;
  uuid: string;
  name: string;
  type: 'STANDARD' | 'MULTIVARIATE' | '';
  default_enabled: boolean;
  initial_value: string | null;
  created_date: string;
  description: string | null;
  tags: number[];
  multivariate_options: MultivariateOption[];
  is_archived: boolean;
  project: number;
  /** Only present when listed with `?environment=<id>`. */
  lifecycle_stage?: LifecycleStage | null;
  num_segment_overrides?: number | null;
  num_identity_overrides?: number | null;
  last_modified_in_any_environment?: string | null;
}

export type FeatureStateValue = string | number | boolean | null;

/** How `/features/featurestates/` returns a value. Other endpoints return it plain. */
export interface TypedFeatureStateValue {
  type: 'unicode' | 'int' | 'bool';
  string_value: string | null;
  integer_value: number | null;
  boolean_value: boolean | null;
}

/** Collapse either representation to a plain value. */
export function plainValue(value: FeatureStateValue | TypedFeatureStateValue | undefined): FeatureStateValue {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') return value;
  switch (value.type) {
    case 'int':
      return value.integer_value;
    case 'bool':
      return value.boolean_value;
    default:
      return value.string_value;
  }
}

/** The value a multivariate option serves. */
export function optionValue(option: MultivariateOption): FeatureStateValue {
  switch (option.type) {
    case 'int':
      return option.integer_value;
    case 'bool':
      return option.boolean_value;
    default:
      return option.string_value;
  }
}

export interface MultivariateFeatureStateValue {
  id?: number;
  multivariate_feature_option: number;
  percentage_allocation: number;
}

export interface FeatureState {
  id: number;
  uuid: string;
  feature: number;
  environment: number | null;
  identity: number | null;
  feature_segment: number | null;
  enabled: boolean;
  feature_state_value: FeatureStateValue | TypedFeatureStateValue;
  multivariate_feature_state_values: MultivariateFeatureStateValue[];
  created_at: string;
  updated_at: string;
  live_from: string | null;
  deleted_at: string | null;
}

export interface SegmentCondition {
  operator: string;
  /** `$.identity.key` for a percentage split (Flagsmith requires one). */
  property: string;
  value: string;
}

export interface SegmentRule {
  type: 'ALL' | 'ANY' | 'NONE';
  rules?: SegmentRule[];
  conditions?: SegmentCondition[];
}

export interface Segment {
  id: number;
  name: string;
  description?: string;
  /** Set for a feature-specific segment. */
  feature?: number | null;
  rules: SegmentRule[];
}

export interface Tag {
  id: number;
  uuid: string;
  label: string;
  color: string;
  description: string | null;
  project: number;
  is_permanent: boolean;
  is_system_tag: boolean;
  type: 'NONE' | 'STALE' | 'GITHUB' | 'UNHEALTHY' | 'GITLAB';
}

export type ExperimentStatus = 'created' | 'running' | 'paused' | 'completed';

export interface Experiment {
  id: number;
  name: string;
  hypothesis: string;
  status: ExperimentStatus;
  feature: { id: number; name: string } | number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
  /**
   * The rollout the experiment serves through its system segment override.
   * Flagsmith clears it when that override is removed, so a completed
   * experiment that still has one is still splitting users.
   */
  experiment_rollout?: {
    enabled: boolean;
    rollout_percentage: number;
    multivariate_feature_state_values: { multivariate_feature_option: number; percentage_allocation: number }[];
  } | null;
}

/** `chance_to_win` is already flipped for lower-is-better metrics. */
export interface Inference {
  lift: number;
  ci_low: number;
  ci_high: number;
  chance_to_win: number;
}

export interface VariantStats {
  n: number;
  sum: number;
  sum_squares: number;
}

export interface MetricResult {
  metric_id: number;
  variants: Record<string, VariantStats>;
  /** Keyed by treatment variant key; control is the baseline and absent. */
  inference: Record<string, Inference | null>;
}

export interface ResultsPayload {
  srm_p_value: number | null;
  metrics: MetricResult[];
}

export interface ExperimentResults {
  as_of: string | null;
  last_error_at: string | null;
  refresh_requested_at: string | null;
  payload: ResultsPayload | null;
  is_final: boolean;
}

export interface SubmittedCodeReference {
  feature_name: string;
  file_path: string;
  line_number: number;
}

export interface CodeReferencesScan {
  repository_url: string;
  vcs_provider?: 'github';
  revision: string;
  code_references: SubmittedCodeReference[];
}

export interface EnvironmentWebhook {
  id: number;
  url: string;
  enabled: boolean;
  secret?: string | null;
}
