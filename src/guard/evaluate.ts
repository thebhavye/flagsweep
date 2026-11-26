// What a change made in the Flagsmith dashboard does to the code that reads
// the flag. Pure: takes the webhook event, the code's references and the
// current Flagsmith state, so it can be tested without a server.
//
// Open-source Flagsmith has no approval step before a change goes live
// (change requests need the separate `workflows_logic` package), so a value
// that breaks the code reaches customers the moment it's saved. The guard is
// the safety net: Flagsmith calls it with a webhook on every flag change.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { findMismatches, servedValues, variantKeys, type Mismatch, type Served } from '../analyze/mismatch.js';
import type { Feature, FeatureState, FeatureStateValue } from '../flagsmith/types.js';
import type { FlagReference } from '../scan/types.js';

/** One side of a FLAG_UPDATED webhook (environments/models.py `generate_webhook_feature_state_data`). */
export interface WebhookState {
  feature: { id: number; name: string; project?: { id: number; name: string } };
  environment: { id: number; name: string };
  identity: number | null;
  identity_identifier: string | null;
  feature_segment: { segment: { id: number; name: string } } | null;
  enabled: boolean;
  feature_state_value: FeatureStateValue;
}

export interface FlagUpdatedEvent {
  event_type: 'FLAG_UPDATED';
  data: {
    changed_by?: string;
    timestamp?: string;
    new_state: WebhookState | null;
    previous_state?: WebhookState | null;
  };
}

/**
 * Check `X-Flagsmith-Signature`: HMAC-SHA256 of the raw body with the
 * webhook's secret, hex encoded (core/signing.py `sign_payload`).
 */
export function verifySignature(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(body).digest('hex');
  const given = Buffer.from(signature, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** The event, if it's a flag change the guard acts on. */
export function parseEvent(body: unknown): FlagUpdatedEvent | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const event = body as Partial<FlagUpdatedEvent>;
  if (event.event_type !== 'FLAG_UPDATED' || !event.data?.new_state?.feature?.name) return undefined;
  return event as FlagUpdatedEvent;
}

export interface Verdict {
  flag: string;
  environment: string;
  /** "environment default", "segment override (beta users)", "identity override (jane@…)". */
  scope: string;
  changedBy?: string;
  from?: { enabled: boolean; value: FeatureStateValue };
  to: { enabled: boolean; value: FeatureStateValue };
  /** Not read in the scanned code: nothing to check. */
  unread: boolean;
  /** Mismatches this change created. */
  introduced: Mismatch[];
  /** Mismatches this change fixed. */
  fixed: Mismatch[];
  /** Every mismatch the flag has now, so the dashboard tag can follow it. */
  current: Mismatch[];
  /** Whether the change can be undone through the API: an environment default with a previous state. */
  revertible: boolean;
}

/**
 * @param states every environment's feature states as Flagsmith has them now,
 *   which already include the change
 */
export function evaluateChange(
  event: FlagUpdatedEvent,
  references: FlagReference[],
  feature: Feature,
  environments: { id: number; name: string }[],
  states: Map<number, FeatureState[]>,
  options: { complete: boolean },
): Verdict {
  const next = event.data.new_state!;
  const previous = event.data.previous_state ?? null;
  const scope = scopeOf(next);
  const base = {
    flag: next.feature.name,
    environment: next.environment.name,
    scope,
    changedBy: event.data.changed_by,
    from: previous ? { enabled: previous.enabled, value: previous.feature_state_value } : undefined,
    to: { enabled: next.enabled, value: next.feature_state_value },
    revertible: previous !== null && scope === 'environment default',
  };
  if (references.length === 0) return { ...base, unread: true, introduced: [], fixed: [], current: [] };

  const mismatchOptions = { ...options, variantKeys: variantKeys(feature) };
  const now = servedValues(feature, environments, states);
  const before = substitute(now, next, previous);
  const current = findMismatches(references, now, mismatchOptions);
  const earlier = findMismatches(references, before, mismatchOptions);
  // Compared piece by piece, so a change that breaks Production is reported
  // even when Development was already broken on the same line.
  const units = (m: Mismatch) => m.units.map((u) => `${m.kind}:${m.file}:${m.line}:${u}`);
  const had = new Set(earlier.flatMap(units));
  const has = new Set(current.flatMap(units));
  return {
    ...base,
    unread: false,
    introduced: current.filter((m) => units(m).some((u) => !had.has(u))),
    fixed: earlier.filter((m) => units(m).some((u) => !has.has(u))),
    current,
  };
}

/** What Flagsmith served before the change: the changed entry put back as it was. */
function substitute(now: Served[], next: WebhookState, previous: WebhookState | null): Served[] {
  const source = scopeKind(next);
  const index = now.findIndex((s) => s.environment === next.environment.name && s.source === source
    && s.enabled === next.enabled && s.value === next.feature_state_value);
  if (index === -1) return now; // already changed again; nothing to compare with
  const before = [...now];
  if (previous) before[index] = { ...before[index]!, enabled: previous.enabled, value: previous.feature_state_value };
  else before.splice(index, 1); // a new override: before, it didn't exist
  return before;
}

function scopeKind(state: WebhookState): Served['source'] {
  if (state.identity !== null && state.identity !== undefined) return 'identity override';
  if (state.feature_segment) return 'segment override';
  return 'environment default';
}

function scopeOf(state: WebhookState): string {
  if (state.identity !== null && state.identity !== undefined) return `identity override (${state.identity_identifier ?? state.identity})`;
  if (state.feature_segment) return `segment override (${state.feature_segment.segment.name})`;
  return 'environment default';
}

/** One message for a person: what changed, what it breaks, and what to do. */
export function explain(verdict: Verdict): string {
  const who = verdict.changedBy ? ` by ${verdict.changedBy}` : '';
  const change = verdict.from
    ? `${show(verdict.from)} → ${show(verdict.to)}`
    : `new ${verdict.scope}: ${show(verdict.to)}`;
  const lines = [`${verdict.flag} changed in ${verdict.environment}${who} (${verdict.scope}): ${change}`];
  for (const m of verdict.introduced) {
    lines.push(`  ✗ ${m.file}:${m.line}  ${m.message}`);
    if (m.hint) lines.push(`    ${m.hint}`);
  }
  for (const m of verdict.fixed) lines.push(`  ✓ fixed: ${m.file}:${m.line}`);
  return lines.join('\n');
}

function show(state: { enabled: boolean; value: FeatureStateValue }): string {
  const value = state.value === null || state.value === '' ? '' : ` ${JSON.stringify(state.value)}`;
  return `${state.enabled ? 'on' : 'off'}${value}`;
}
