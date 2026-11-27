/** The official Flagsmith MCP server's tools that write a flag's value or enabled state. No imports: the hook entry loads this alone. */
export const GATED_OPERATIONS = [
  'update_feature_state',
  'update_environment_feature_state',
  'create_segment_override',
  'update_environment_feature_version_state',
  'create_environment_feature_version_state',
] as const;
export type GatedOperation = (typeof GATED_OPERATIONS)[number];
