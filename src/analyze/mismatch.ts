// Where the code and Flagsmith disagree about a flag's value, so the code
// silently does something nobody configured.
//
// Two kinds, both checked against every value Flagsmith can serve: each
// environment's value, every segment and identity override, and every
// multivariate variant.
//
// 1. Type: an OpenFeature typed read gets its default whenever the value
//    isn't of the requested type. Flagsmith's provider checks
//    `isinstance(value, float)` and so on (openfeature_flagsmith/provider.py),
//    and Flagsmith stores only strings, integers and booleans: a dashboard
//    value of 0.15 is saved as the string "0.15". So `get_float_value()` can
//    never return a Flagsmith value, and nothing raises: OpenFeature returns
//    the default and records a TYPE_MISMATCH that nobody reads.
//
// 2. Comparison: the code compares the value with a literal no environment,
//    override or variant ever serves (`tier == "Express"` when Flagsmith
//    serves "express"), so that branch can never run.

import type { Feature, FeatureState, FeatureStateValue } from '../flagsmith/types.js';
import { optionValue, plainValue } from '../flagsmith/types.js';
import type { Comparison, FlagReference, Literal, OpenFeatureRuntime, ValueType } from '../scan/types.js';

/** One value Flagsmith can serve, and where it comes from. */
export interface Served {
  environment: string;
  /** "environment default", "segment override", "identity override", or `variant "key"`. */
  source: string;
  enabled: boolean;
  value: FeatureStateValue;
}

export interface Mismatch {
  /**
   * `type`: a typed read falls back to its default, or converts lossily.
   * `comparison`: the code compares with a value Flagsmith never serves.
   * `disagreement`: two readers on different providers get different results.
   * `disabled`: the web provider returns a value although the flag is off.
   * `exposure`: a running experiment's variant is shown without recording an exposure.
   */
  kind: 'type' | 'comparison' | 'disagreement' | 'disabled' | 'exposure';
  file: string;
  line: number;
  /** What's wrong and what it does, in a sentence or two. */
  message: string;
  /** How to fix it, when there's an obvious way. */
  hint?: string;
  /**
   * The pieces that make up the mismatch, so two can be told apart when the
   * message changes: each environment (and override) a typed read falls back
   * in, or the literal a comparison uses.
   */
  units: string[];
}

/**
 * Every value a flag can serve in the given environments.
 * @param states every feature state of each environment (default, segment and identity level)
 */
export function servedValues(feature: Feature, environments: { id: number; name: string }[], states: Map<number, FeatureState[]>): Served[] {
  const served: Served[] = [];
  for (const environment of environments) {
    for (const state of states.get(environment.id) ?? []) {
      if (state.feature !== feature.id) continue;
      const source = state.identity !== null ? 'identity override' : state.feature_segment !== null ? 'segment override' : 'environment default';
      served.push({ environment: environment.name, source, enabled: state.enabled, value: plainValue(state.feature_state_value) });
      for (const allocation of state.multivariate_feature_state_values ?? []) {
        if (allocation.percentage_allocation <= 0) continue;
        const option = feature.multivariate_options.find((o) => o.id === allocation.multivariate_feature_option);
        if (!option) continue;
        served.push({ environment: environment.name, source: `variant "${option.key ?? option.id}"`, enabled: state.enabled, value: optionValue(option) });
      }
    }
  }
  return served;
}

/** What a typed read returns: the converted value, or undefined for the caller's default. */
export type Outcome = { value: Literal | object; lossy?: boolean } | undefined;

/**
 * What a Flagsmith OpenFeature provider returns for a typed read of this
 * value, or undefined when OpenFeature falls back to the caller's default.
 * Each provider is mirrored from its source, and the model is tested against
 * the real SDKs' answers (test/fixtures/flagsmith/sdk-matrix.json).
 */
export function openFeatureOutcome(expects: ValueType, served: Pick<Served, 'enabled' | 'value'>, runtime: OpenFeatureRuntime = 'python'): Outcome {
  switch (runtime) {
    case 'python':
      return pythonOutcome(expects, served);
    case 'node':
      return nodeOutcome(expects, served);
    case 'web':
      return webOutcome(expects, served);
    case 'js': {
      // The provider isn't known: only what both would do is certain.
      const node = nodeOutcome(expects, served);
      const web = webOutcome(expects, served);
      return JSON.stringify(node) === JSON.stringify(web) ? node : undefined;
    }
  }
}

/** The outcomes a read can have for this value: one, or two when the JS provider isn't known. */
export function possibleOutcomes(expects: ValueType, served: Pick<Served, 'enabled' | 'value'>, runtime: OpenFeatureRuntime): Outcome[] {
  return runtime === 'js' ? [nodeOutcome(expects, served), webOutcome(expects, served)] : [openFeatureOutcome(expects, served, runtime)];
}

/** openfeature_flagsmith/provider.py `_resolve`: disabled raises; exact isinstance checks. */
function pythonOutcome(expects: ValueType, served: Pick<Served, 'enabled' | 'value'>): Outcome {
  if (!served.enabled) return undefined;
  const { value } = served;
  switch (expects) {
    case 'string':
      return typeof value === 'string' ? { value } : undefined;
    case 'integer':
    case 'number':
      // isinstance(True, int) is True in Python, so a boolean passes.
      return typeof value === 'number' || typeof value === 'boolean' ? { value } : undefined;
    case 'float':
      // Flagsmith's numbers are always integers, and isinstance(25, float) is False.
      return undefined;
    case 'object':
      return parseObject(value, (parsed) => parsed !== null && typeof parsed === 'object');
  }
}

/** @openfeature/flagsmith-provider `resolve` and `typeFactory`: disabled → default; parseFloat for numbers. */
function nodeOutcome(expects: ValueType, served: Pick<Served, 'enabled' | 'value'>): Outcome {
  if (!served.enabled) return undefined;
  const { value } = served;
  if (value === null) return undefined;
  switch (expects) {
    case 'string':
      return { value: String(value) };
    case 'number':
    case 'integer':
    case 'float': {
      if (typeof value === 'number') return Number.isFinite(value) ? { value } : undefined;
      const parsed = parseFloat(value as unknown as string);
      if (!Number.isFinite(parsed)) return undefined;
      // parseFloat stops at the first character that isn't part of a number: "1,000" → 1.
      return { value: parsed, ...(Number(String(value).trim()) !== parsed ? { lossy: true } : {}) };
    }
    case 'object':
      return parseObject(value, (parsed) => typeof parsed === 'object'); // typeof null is 'object'
  }
}

/**
 * @openfeature/flagsmith-client-provider `evaluate` and `typeFactory`. The
 * value comes from `flagsmith.getValue()`, which ignores whether the flag is
 * enabled; Number() for numbers; a wrong type throws TypeMismatchError, and
 * OpenFeature returns the default.
 */
function webOutcome(expects: ValueType, served: Pick<Served, 'enabled' | 'value'>): Outcome {
  const { value } = served;
  if (value === null) return undefined;
  switch (expects) {
    case 'string':
      return { value: `${value}` };
    case 'number':
    case 'integer':
    case 'float':
      if (typeof value === 'number') return { value };
      if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return { value: Number(value) };
      return undefined;
    case 'object':
      return parseObject(value, (parsed) => typeof parsed === 'object');
  }
}

function parseObject(value: FeatureStateValue, accept: (parsed: unknown) => boolean): Outcome {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return accept(parsed) ? { value: parsed as object } : undefined;
  } catch {
    return undefined;
  }
}

/** Which provider resolves a read. Python reads without one recorded are Python's. */
export function runtimeOf(ref: FlagReference): OpenFeatureRuntime {
  return ref.runtime ?? (ref.language === 'python' ? 'python' : 'js');
}

const RUNTIME_NAME: Record<OpenFeatureRuntime, string> = {
  python: "Flagsmith's Python provider",
  node: "Flagsmith's Node provider",
  web: "Flagsmith's web provider",
  js: 'a Flagsmith JS provider',
};

/** Whether a served value equals a literal under a comparison's language rules. */
export function equals(served: FeatureStateValue, literal: Literal, semantics: Comparison['semantics']): boolean {
  switch (semantics) {
    case 'strict':
    case 'identity':
      return served === literal;
    case 'loose':
      return looseEquals(served, literal);
    case 'python': {
      // Python's ==: booleans are numbers (True == 1), strings equal only strings.
      const a = typeof served === 'boolean' ? Number(served) : served;
      const b = typeof literal === 'boolean' ? Number(literal) : literal;
      return a === b;
    }
  }
}

/** JavaScript's == for the primitives Flagsmith serves. */
function looseEquals(a: FeatureStateValue, b: Literal): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a === typeof b) return a === b;
  const number = (v: string | number | boolean) => (typeof v === 'string' ? (v.trim() === '' ? 0 : Number(v)) : Number(v));
  return number(a) === number(b);
}

export interface MismatchOptions {
  /** False when some values can't be seen (Edge identity overrides): comparisons are then not checked. */
  complete: boolean;
  /**
   * What an experiment flag's `.variant` can be: each option's key, the SDK's
   * "control", or null (no identity, or a flag with no variants). Verified in
   * the Flagsmith engine: `variant: variant.key ?? null`, else CONTROL_VARIANT.
   */
  variantKeys?: (string | null)[];
}

/** The `.variant` values a flag can produce. */
export function variantKeys(feature: Feature): (string | null)[] {
  if (feature.multivariate_options.length === 0) return [null];
  return [...new Set<string | null>(['control', null, ...feature.multivariate_options.map((o) => o.key)])];
}

export function findMismatches(references: FlagReference[], served: Served[], options: MismatchOptions): Mismatch[] {
  const out: Mismatch[] = [];
  if (served.length === 0) return out;

  for (const ref of references) {
    // ---- type ----------------------------------------------------------------
    if (ref.expects) {
      const runtime = runtimeOf(ref);
      const expects = ref.expects;
      const enabled = served.filter((s) => s.enabled);
      // A value counts as falling back only when every provider it could run on falls back.
      const falling = enabled.filter((s) => possibleOutcomes(expects, s, runtime).every((o) => o === undefined));
      if (runtime === 'node') {
        const lossy = enabled.filter((s) => nodeOutcome(expects, s)?.lossy);
        if (lossy.length > 0) {
          const first = lossy[0]!;
          out.push({
            kind: 'type',
            file: ref.file,
            line: ref.line,
            message: `${ref.method}() reads ${show(first.value)} as ${show(nodeOutcome(expects, first)!.value)}${lossy.length > 1 ? ` (and ${lossy.length - 1} more)` : ''} in ${places(lossy)}: ${RUNTIME_NAME.node} converts with parseFloat, which stops at the first character that isn't part of a number.`,
            hint: 'Store a plain number in Flagsmith (no commas, units or %). The web and Python providers return the default for this value instead.',
            units: lossy.map((s) => `lossy:${s.environment}/${s.source}`),
          });
        }
      }
      if (runtime === 'web') {
        const ignored = served.filter((s) => !s.enabled && webOutcome(expects, s) !== undefined);
        if (ignored.length > 0) {
          out.push({
            kind: 'disabled',
            file: ref.file,
            line: ref.line,
            message: `The flag is off in ${places(ignored)}, but ${ref.method}() still gets ${show(webOutcome(expects, ignored[0]!)!.value)}: ${RUNTIME_NAME.web} returns a value whether or not the flag is enabled.`,
            hint: 'Check the flag with getBooleanValue() (or useBooleanFlagValue()) first, or clear the value when turning the flag off. The Node and Python providers return the default here.',
            units: ignored.map((s) => `disabled:${s.environment}/${s.source}`),
          });
        }
      }
      if (falling.length > 0) {
        const everywhere = falling.length === enabled.length;
        // A Python float default arrives as a JSON number: show 0.0, not 0.
        const fallback = ref.fallback === undefined ? ''
          : ref.expects === 'float' && typeof ref.fallback === 'number' && Number.isInteger(ref.fallback) ? ` ${ref.fallback.toFixed(1)}` : ` ${show(ref.fallback)}`;
        const where = everywhere ? 'Every call' : `In ${places(falling)}, every call`;
        out.push({
          kind: 'type',
          file: ref.file,
          line: ref.line,
          message: `${ref.method}() asks for ${article(ref.expects)}, but Flagsmith serves ${values(falling)}. ${where} returns the default${fallback} instead, without an error.`,
          hint: typeHint(ref.expects, falling),
          units: falling.map((s) => `${s.environment}/${s.source}`),
        });
      }
    }

    // ---- comparisons -----------------------------------------------------------
    if (!ref.compared || !options.complete) continue;
    const possible = possibleValues(ref, served);
    if (!possible) continue;
    for (const comparison of ref.compared) {
      if (comparison.subject === 'variant') {
        const keys = options.variantKeys ?? [null];
        if (keys.some((k) => equals(k, comparison.value, comparison.semantics))) continue;
        const named = keys.filter((k) => k !== null);
        out.push({
          kind: 'comparison',
          file: ref.file,
          line: comparison.line,
          message: named.length > 0
            ? `Compares the variant with ${show(comparison.value)}, but the flag's variants are ${named.map(show).join(', ')}. The branch for ${show(comparison.value)} can't run.`
            : `Compares the variant with ${show(comparison.value)}, but the flag has no variants, so .variant is never set.`,
          hint: comparisonHint(comparison.value, named),
          units: [`variant:${JSON.stringify(comparison.value)}`],
        });
        continue;
      }
      if (possible.some((p) => equals(p.value, comparison.value, comparison.semantics))) continue;
      const shown = unique(possible.map((p) => p.value));
      out.push({
        kind: 'comparison',
        file: ref.file,
        line: comparison.line,
        message: `Compares the value with ${show(comparison.value)}, which Flagsmith never serves: it serves ${shown.map(show).join(', ')}. The branch for ${show(comparison.value)} can't run.`,
        hint: comparisonHint(comparison.value, shown),
        units: [`value:${JSON.stringify(comparison.value)}`],
      });
    }
  }
  out.push(...disagreements(references, served));
  return dedupe(out);
}

/**
 * Typed reads of the same flag on different providers that get different
 * results for the same value: a React page showing 12.5% off while the
 * Python payment service charges full price.
 */
function disagreements(references: FlagReference[], served: Served[]): Mismatch[] {
  const family = (t: ValueType) => (t === 'string' ? 'string' : t === 'object' ? 'object' : 'number');
  const typed = references.filter((r) => r.expects && runtimeOf(r) !== 'js' && family(r.expects) !== 'object');
  const out: Mismatch[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < typed.length; i++) {
    for (let j = i + 1; j < typed.length; j++) {
      const a = typed[i]!;
      const b = typed[j]!;
      if (runtimeOf(a) === runtimeOf(b) || family(a.expects!) !== family(b.expects!)) continue;
      const pair = [`${a.file}:${a.line}`, `${b.file}:${b.line}`].sort().join('|');
      if (seen.has(pair)) continue;
      const differing: { s: Served; va: unknown; vb: unknown }[] = [];
      for (const s of served) {
        const oa = openFeatureOutcome(a.expects!, s, runtimeOf(a));
        const ob = openFeatureOutcome(b.expects!, s, runtimeOf(b));
        if (oa === undefined && ob === undefined) continue; // both use their own defaults: a code choice
        const va = oa ? oa.value : a.fallback;
        const vb = ob ? ob.value : b.fallback;
        if (va === undefined || vb === undefined || va === vb) continue;
        differing.push({ s, va, vb });
      }
      if (differing.length === 0) continue;
      seen.add(pair);
      const { s, va, vb } = differing[0]!;
      const where = s.source === 'environment default' ? s.environment : `${s.environment} (${s.source})`;
      out.push({
        kind: 'disagreement',
        file: b.file,
        line: b.line,
        message: `For ${show(s.value)}${s.enabled ? '' : ' (flag off)'} in ${where}, ${a.file}:${a.line} gets ${show(va)} but ${b.file}:${b.line} gets ${show(vb)}. ${a.method}() runs on ${RUNTIME_NAME[runtimeOf(a)]} and ${b.method}() on ${RUNTIME_NAME[runtimeOf(b)]}, which convert values differently.`,
        hint: 'Store the value in the form every reader accepts (a whole number, or a string read as a string everywhere), or read it the same way on both sides.',
        units: differing.map((d) => `pair:${pair}:${d.s.environment}/${d.s.source}`),
      });
    }
  }
  return out;
}

/**
 * Every value the read can produce. For an OpenFeature typed read that's the
 * values it accepts plus its default, which is always possible: before flags
 * load, on a network error, or when the provider isn't ready. So comparing
 * with the read's own default is never reported, and when the default isn't a
 * literal the set isn't known (undefined).
 */
function possibleValues(ref: FlagReference, served: Served[]): { value: FeatureStateValue }[] | undefined {
  if (!ref.expects) return served.map((s) => ({ value: s.value }));
  const out: { value: FeatureStateValue }[] = [];
  for (const s of served) {
    for (const outcome of possibleOutcomes(ref.expects, s, runtimeOf(ref))) {
      if (outcome === undefined) continue; // the default, added below
      else if (outcome.value === null || typeof outcome.value !== 'object') out.push({ value: outcome.value as FeatureStateValue });
      else return undefined; // a parsed object: comparisons with literals don't apply
    }
  }
  if (ref.fallback === undefined) return undefined;
  out.push({ value: ref.fallback });
  return out;
}

function typeHint(expects: ValueType, falling: Served[]): string | undefined {
  if (expects === 'float') {
    return 'Flagsmith has no float type: a decimal like 0.15 is stored as a string, a whole number as an integer. Read it with get_string_value() and convert it with float().';
  }
  if (expects === 'integer' && falling.some((s) => typeof s.value === 'string' && /^-?\d*\.\d+$/.test(s.value.trim()))) {
    return 'That isn\'t a whole number, so Flagsmith stored it as a string (it has no float type). Use a whole number, or read the flag with get_string_value() and convert it.';
  }
  if (expects === 'integer' && falling.some((s) => typeof s.value === 'string' && /^-?\d+$/.test(s.value.trim()))) {
    return 'The value looks like a number but is stored as a string (Flagsmith only stores 32-bit integers as integers; check for spaces or a leading zero).';
  }
  if (expects === 'object') return 'get_object_value() needs a string holding a JSON object or array.';
  if (falling.every((s) => s.value === null)) return 'The flag has no value set.';
  return undefined;
}

function comparisonHint(literal: Literal, served: FeatureStateValue[]): string | undefined {
  if (typeof literal === 'string') {
    const sameCase = served.find((v) => typeof v === 'string' && v.toLowerCase() === literal.toLowerCase());
    if (sameCase !== undefined) return `Flagsmith serves ${show(sameCase)}: the case differs.`;
    const trimmed = served.find((v) => typeof v === 'string' && v.trim() === literal.trim());
    if (trimmed !== undefined) return `Flagsmith serves ${show(trimmed)}: the whitespace differs.`;
    const numeric = served.find((v) => typeof v === 'number' && String(v) === literal.trim());
    if (numeric !== undefined) return `Flagsmith serves the number ${numeric}, not the string ${show(literal)}.`;
    const near = served.find((v) => typeof v === 'string' && levenshtein(v.toLowerCase(), literal.toLowerCase()) <= 2);
    if (near !== undefined) return `Did you mean ${show(near)}?`;
  }
  if (typeof literal === 'number') {
    const asString = served.find((v) => typeof v === 'string' && Number(v) === literal);
    if (asString !== undefined) return `Flagsmith serves the string ${show(asString)}, not the number ${literal}.`;
  }
  if (typeof literal === 'boolean') {
    const asString = served.find((v) => typeof v === 'string' && v.toLowerCase() === String(literal));
    if (asString !== undefined) return `Flagsmith serves the string ${show(asString)}, not the boolean.`;
  }
  return undefined;
}

function values(served: Served[]): string {
  const described = unique(served.map((s) => s.value)).map((v) => (v === null ? 'no value' : `${kind(v)} ${show(v)}`));
  return described.length <= 3 ? described.join(', ') : `${described.slice(0, 3).join(', ')} and ${described.length - 3} more`;
}

function places(served: Served[]): string {
  return unique(served.map((s) => (s.source === 'environment default' ? s.environment : `${s.environment} (${s.source})`))).join(', ');
}

function kind(value: Exclude<FeatureStateValue, null>): string {
  return typeof value === 'string' ? 'the string' : typeof value === 'number' ? 'the integer' : 'the boolean';
}

function article(type: ValueType): string {
  return { string: 'a string', integer: 'an integer', float: 'a float', number: 'a number', object: 'a JSON object' }[type];
}

function show(value: unknown): string {
  return value === null ? 'null' : JSON.stringify(value);
}

function unique<T>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${typeof item}:${JSON.stringify(item)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupe(mismatches: Mismatch[]): Mismatch[] {
  const seen = new Set<string>();
  return mismatches.filter((m) => {
    const key = `${m.kind}:${m.file}:${m.line}:${m.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function levenshtein(a: string, b: string): number {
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
