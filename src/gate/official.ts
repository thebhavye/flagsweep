// A gate in front of Flagsmith's own MCP server.
//
// Flagsmith's official MCP server gives an AI assistant the Management API:
// it can set any flag to any value. It can't see the code, so it will store
// the text "12.5" (or even the text "10") for a flag the code reads with
// get_integer_value(), and every read silently falls back to its default.
//
// This runs as a Claude Code PreToolUse hook: before a call to one of the
// official server's write tools goes out, Flagsweep checks the value against
// every read of the flag in the code. A change that would break the code is
// blocked, with the reason and a typed value that works, sent back to the
// assistant. A safe change is left to the client's normal permission prompt:
// the gate only ever blocks or asks, it never approves anything itself.

import { dashboardValue } from '../analyze/contract.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, FeatureState, FeatureStateValue } from '../flagsmith/types.js';
import { plainValue } from '../flagsmith/types.js';
import { explain } from '../guard/evaluate.js';
import { fetchFlagState, previewChange, type PreviewTarget } from '../guard/preview.js';
import { cliFix } from './cli.js';
import type { FlagReference } from '../scan/types.js';

import { GATED_OPERATIONS, type GatedOperation } from './operations.js';
export { GATED_OPERATIONS, type GatedOperation };

/** A Claude Code hook matcher for those tools under any server name, and for shell commands (the Flagsmith CLI). */
export const GATE_MATCHER = `mcp__.*__(${GATED_OPERATIONS.join('|')})|Bash|PowerShell`;

export interface OfficialCall {
  operation: GatedOperation;
  /** The feature state written (update tools). */
  stateId?: number;
  featureId?: number;
  /** Environment api key or numeric id, as the call gave it. */
  environment?: string | number;
  /** For a new segment override: the segment. */
  segmentId?: number;
  enabled?: boolean;
  /** The value as Flagsmith will store it; absent when the call leaves the value as it is. */
  value?: { stored: FeatureStateValue; typed: unknown };
}

/** The operation a tool name refers to: `mcp__<server>__<operation>`, or the bare name. */
export function operationOf(toolName: string): GatedOperation | undefined {
  const name = toolName.startsWith('mcp__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
  return (GATED_OPERATIONS as readonly string[]).includes(name) ? (name as GatedOperation) : undefined;
}

const record = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
};
const integer = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : undefined;
};

/**
 * What Flagsmith stores for a typed `feature_state_value`, the way its
 * serializer reads it: the `type` picks the field. Without a type, the one
 * field that is set.
 */
export function storedValue(typed: unknown): FeatureStateValue {
  const object = typeof typed === 'object' && typed !== null ? record(typed) : undefined;
  if (!object) {
    // A plain value: Flagsmith keeps booleans and 32-bit integers, and stores
    // anything else as text. Seen live: an assistant sent 12.5, Flagsmith stored "12.5".
    if (typed === undefined || typed === null) return null;
    if (typeof typed === 'boolean' || typeof typed === 'string') return typed;
    if (typeof typed === 'number' && Number.isInteger(typed) && typed >= -2147483648 && typed <= 2147483647) return typed;
    return String(typed);
  }
  switch (object.type) {
    case 'int':
      return (object.integer_value ?? null) as FeatureStateValue;
    case 'bool':
      return (object.boolean_value ?? null) as FeatureStateValue;
    case 'unicode':
      return (object.string_value ?? null) as FeatureStateValue;
    default:
      return (object.integer_value ?? object.boolean_value ?? object.string_value ?? null) as FeatureStateValue;
  }
}

/** Read a call's arguments, whether the body's fields are flattened into them (FastMCP's default) or under `body`. */
export function parseOfficialCall(toolName: string, input: unknown): OfficialCall | undefined {
  const operation = operationOf(toolName);
  const raw = record(input);
  if (!operation || !raw) return undefined;
  const args = { ...raw, ...(record(raw.body) ?? {}) };
  const call: OfficialCall = { operation };
  // FastMCP names the path's id `id__path` when the body also has an `id` (the official server's update tools do).
  const id = integer(args.id__path ?? args.id);
  if (id !== undefined && operation !== 'create_segment_override' && operation !== 'create_environment_feature_version_state') call.stateId = id;
  call.featureId = integer(args.feature_pk ?? args.feature);
  const environment = args.environment_api_key ?? args.environment_pk ?? args.environment;
  if (typeof environment === 'string' || typeof environment === 'number') call.environment = integer(environment) ?? environment;
  const segment = record(args.feature_segment);
  call.segmentId = integer(segment?.segment);
  if (typeof args.enabled === 'boolean') call.enabled = args.enabled;
  if ('feature_state_value' in args) call.value = { stored: storedValue(args.feature_state_value), typed: args.feature_state_value };
  return call;
}

export type GateDecision =
  | { decision: 'pass'; reason: string }
  | { decision: 'deny'; reason: string }
  | { decision: 'ask'; reason: string };

export interface GateContext {
  client: FlagsmithClient;
  projectId: number;
  references: FlagReference[];
  ignoreEnvironments?: string[];
  /** How to word fixes: as MCP tool arguments, or as Flagsmith CLI flags. */
  style?: 'mcp' | 'cli';
}

/** Check one call against the code. */
export async function gateCall(call: OfficialCall, context: GateContext): Promise<GateDecision> {
  const { client, projectId } = context;
  const environments = await client.listEnvironments(projectId);
  const byReference = (ref: string | number | undefined) => environments.find((e) => e.api_key === ref || e.id === ref);

  // Which state, feature and environment the call writes.
  let environment = byReference(call.environment);
  let written: FeatureState | undefined;
  if (call.stateId !== undefined && !call.operation.includes('version')) {
    for (const candidate of environment ? [environment] : environments) {
      written = (await client.listAllFeatureStates(candidate.id)).find((s) => s.id === call.stateId);
      if (written) {
        environment = candidate;
        break;
      }
    }
  }
  const featureId = written?.feature ?? call.featureId;
  if (!environment || featureId === undefined) {
    return { decision: 'ask', reason: `Flagsweep couldn't tell which flag and environment this ${call.operation} call changes, so it couldn't check it against the code. Check it yourself before approving.` };
  }
  const feature = (await client.listFeatures(projectId)).find((f) => f.id === featureId);
  if (!feature) return { decision: 'ask', reason: `Feature ${featureId} isn't in project ${projectId}, the project Flagsweep checks. Check this change yourself before approving.` };

  const references = context.references.filter((r) => r.flag === feature.name);
  if (references.length === 0) return { decision: 'pass', reason: `"${feature.name}" isn't read in this code; nothing here can break.` };

  const state = await fetchFlagState(client, projectId, feature.name, context.ignoreEnvironments);
  if (!state || !state.environments.some((e) => e.id === environment!.id)) {
    return { decision: 'pass', reason: `${environment.name} is left out of Flagsweep's checks.` };
  }

  const target = await targetOf(call, written, client, projectId);
  const base = written ?? (state.states.get(environment.id) ?? []).find((s) => s.identity === null && s.feature_segment === null);
  const enabled = call.enabled ?? base?.enabled ?? true;
  const stored = call.value ? call.value.stored : plainValue(base?.feature_state_value);
  const verdict = previewChange(references, state, { environment, enabled, value: stored, target });
  if (verdict.introduced.length === 0) {
    return { decision: 'pass', reason: `Flagsweep checked ${references.length} read(s) of "${feature.name}": safe.` };
  }

  const fixes = alternatives(stored, (candidate) => previewChange(references, state, { environment: environment!, enabled, value: candidate, target }).introduced.length === 0);
  const as = typeof stored === 'string' ? `the text ${JSON.stringify(stored)}` : `the ${typeof stored} ${JSON.stringify(stored)}`;
  return {
    decision: 'deny',
    reason: [
      call.value === undefined && call.enabled !== undefined
        ? `Blocked by Flagsweep: turning "${feature.name}" ${call.enabled ? 'on' : 'off'} in ${environment.name} breaks the code that reads it.`
        : `Blocked by Flagsweep: Flagsmith would store ${as}, and that breaks the code that reads "${feature.name}".`,
      explain(verdict).replace(' changed in ', ' if set in '),
      ...(typeof stored === 'string' && /^-?\d+(\.\d+)?$/.test(stored.trim())
        ? [context.style === 'cli'
          ? (/^-?\d+$/.test(stored.trim()) ? `--type string makes the CLI store ${stored} as text.` : `${stored} isn't a whole number, so the CLI stores it as text.`)
          : typeof call.value?.typed === 'number'
            ? `Flagsmith keeps only whole 32-bit numbers as numbers; it stores ${call.value.typed} as text.`
            : `This call sends the number as text, so that is how Flagsmith stores it.`]
        : []),
      ...(fixes.length > 0
        ? [context.style === 'cli'
          ? cliFix(feature.name, fixes)
          : `Values that work: ${fixes.map((v) => JSON.stringify(v)).join(' or ')}. Send it as feature_state_value ${JSON.stringify(fixes[0])} or typed, ${fixes.map((v) => JSON.stringify(typedFor(v))).join(' or ')}.`]
        : []),
      'Nothing was sent to Flagsmith.',
    ].join('\n'),
  };
}

async function targetOf(call: OfficialCall, written: FeatureState | undefined, client: FlagsmithClient, projectId: number): Promise<PreviewTarget> {
  const segmentName = async (segmentId: number) => (await client.listSegments(projectId).catch(() => [])).find((s) => s.id === segmentId)?.name;
  if (written) {
    if (written.feature_segment === null) return { kind: 'state', stateId: written.id };
    const featureSegment = await client.getFeatureSegment(written.feature_segment).catch(() => undefined);
    return { kind: 'state', stateId: written.id, segmentName: featureSegment ? await segmentName(featureSegment.segment) : undefined };
  }
  if (call.segmentId !== undefined) return { kind: 'new-segment', segmentId: call.segmentId, segmentName: await segmentName(call.segmentId) };
  return { kind: 'default' };
}

/** Values close to the one asked for that pass, as Flagsmith would store them. */
function alternatives(stored: FeatureStateValue, passes: (value: FeatureStateValue) => boolean): FeatureStateValue[] {
  const candidates: FeatureStateValue[] = [];
  if (typeof stored === 'string') {
    const text = stored.trim();
    if (/^-?\d+(\.\d+)?$/.test(text)) {
      const n = Number(text);
      candidates.push(...new Set([Math.floor(n), Math.ceil(n)]));
    } else if (/^(true|false)$/i.test(text)) {
      candidates.push(text.toLowerCase() === 'true');
    }
    candidates.push(dashboardValue(text));
  } else if (typeof stored === 'number' || typeof stored === 'boolean') {
    candidates.push(String(stored));
  }
  const seen = new Set<string>();
  return candidates.filter((c) => {
    const key = JSON.stringify(c);
    if (seen.has(key) || key === JSON.stringify(stored)) return false;
    seen.add(key);
    return passes(c);
  });
}

/** A value as the official tools take it. */
export function typedFor(value: FeatureStateValue): Record<string, unknown> {
  if (typeof value === 'number') return { type: 'int', integer_value: value };
  if (typeof value === 'boolean') return { type: 'bool', boolean_value: value };
  return { type: 'unicode', string_value: value ?? '' };
}

/** Claude Code's PreToolUse output for a decision; nothing for a pass, so the client's own permission prompt still applies. */
export function hookOutput(result: GateDecision): string | undefined {
  if (result.decision === 'pass') return undefined;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: result.decision, permissionDecisionReason: result.reason } });
}

export type { Environment };
