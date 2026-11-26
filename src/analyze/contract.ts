// What the code needs from a flag, written for the person editing it in the
// Flagsmith dashboard. The guard catches a breaking change after it's saved;
// this puts the rules where the change is made, before it's saved.
//
// Every rule comes from the measured provider behaviour (mismatch.ts and
// test/fixtures/flagsmith/sdk-matrix.json) and from how the dashboard stores
// what's typed (frontend Utils.getTypedValue: a whole number becomes an
// integer, true/false a boolean, anything else text).

import type { FeatureStateValue } from '../flagsmith/types.js';
import type { FlagReference, Wrapper } from '../scan/types.js';
import { recordsExposure } from './exposure.js';
import { runtimeOf } from './mismatch.js';

export const CONTRACT_START = '— Flagsweep: how the code reads this flag —';
export const CONTRACT_END = '— end Flagsweep —';

/** How the dashboard stores what's typed, in brief. */
const STORED = 'the dashboard stores a whole number as a number, true/false as a boolean, anything else as text';

export interface ContractOptions {
  wrappers: Wrapper[];
  exposureHook: boolean;
}

/** The lines describing what every read of one flag needs. Empty when the code doesn't read it. */
export function contractLines(references: FlagReference[], options: ContractOptions): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const ref of references) {
    if (ref.read === 'exposure') continue;
    const line = `• ${ref.file}:${ref.line} ${ref.method}()${defaultText(ref)}: ${needs(ref)}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  const checked = new Map<string, string[]>();
  for (const ref of references) {
    for (const c of ref.compared ?? []) {
      // Checking for the read's own default isn't a rule about the flag.
      if (c.subject !== 'variant' && ref.read === 'value_or_default' && c.value === ref.fallback) continue;
      const key = c.subject === 'variant' ? `variant ${JSON.stringify(c.value)}` : JSON.stringify(c.value);
      checked.set(key, [...(checked.get(key) ?? []), `${ref.file}:${c.line}`]);
    }
  }
  if (checked.size > 0) {
    lines.push(`Values the code checks for: ${[...checked].map(([value, at]) => `${value} (${[...new Set(at)].join(', ')})`).join('; ')}. Any other value takes the code's "otherwise" branch.`);
  }
  const exposing = references.filter((r) => recordsExposure(r, options));
  if (exposing.length > 0) {
    lines.push(`Experiments count users shown the variant at ${exposing.map((r) => `${r.file}:${r.line}`).join(', ')}; other reads aren't counted.`);
  }
  return lines;
}

function defaultText(ref: FlagReference): string {
  return ref.read === 'value_or_default' && ref.fallback !== undefined ? `, default ${JSON.stringify(ref.fallback)}` : '';
}

/** What one read accepts, and what it does otherwise. */
function needs(ref: FlagReference): string {
  switch (ref.read) {
    case 'enabled':
      return 'only on/off matters; the value is ignored.';
    case 'value':
      return `uses the value as stored (${STORED}).`;
    case 'flag':
    case 'flags':
      return `reads on/off and the value as stored (${STORED}).`;
    case 'exposure':
      return 'records an experiment exposure.';
    case 'value_or_default':
      return typedNeeds(ref);
  }
}

function typedNeeds(ref: FlagReference): string {
  const runtime = runtimeOf(ref);
  const fallback = ref.fallback !== undefined ? JSON.stringify(ref.fallback) : 'its default';
  const off = runtime === 'web' ? ' Returns the value even when the flag is off.' : ` Off → ${fallback}.`;
  switch (ref.expects) {
    case 'integer':
      return `needs a whole number. A decimal like 12.5, or anything else, is stored as text, and this read then returns ${fallback}.${off}`;
    case 'float':
      return `can never read a Flagsmith value: Flagsmith has no decimal type, so this always returns ${fallback}.`;
    case 'number':
      if (runtime === 'python') return `needs a whole number; anything else returns ${fallback}.${off}`;
      if (runtime === 'node') return `needs a number. Text is read with parseFloat, so "1,000" becomes 1 and "10%" becomes 10.${off}`;
      if (runtime === 'web') return `needs a number, or text that is exactly a number; anything else returns ${fallback}.${off}`;
      return `needs a number; anything else returns ${fallback}.${off}`;
    case 'string':
      if (runtime === 'python') return `needs text. A whole number or true/false typed in the dashboard is stored as a number or boolean, and this read then returns ${fallback}.${off}`;
      return `any value, as text.${off}`;
    case 'object':
      return `needs JSON text (an object or array); anything else returns ${fallback}.${off}`;
    default:
      return `returns ${fallback} unless the value has the type it asks for.${off}`;
  }
}

/** The description with the Flagsweep block put in, replaced, or (with no lines) taken out. The rest is left as written. */
export function mergeDescription(existing: string | null | undefined, lines: string[]): string {
  const text = (existing ?? '').replace(/\r\n/g, '\n');
  const start = text.indexOf(CONTRACT_START);
  const end = text.indexOf(CONTRACT_END, start + 1);
  const own = start === -1 ? text : (text.slice(0, start) + (end === -1 ? '' : text.slice(end + CONTRACT_END.length))).replace(/\n{3,}/g, '\n\n');
  const kept = own.trim();
  if (lines.length === 0) return kept;
  const block = [CONTRACT_START, ...lines, CONTRACT_END].join('\n');
  return kept ? `${kept}\n\n${block}` : block;
}

/**
 * How the Flagsmith dashboard stores what's typed into a value field
 * (frontend common/utils/utils.tsx `getTypedValue`): a whole number without
 * leading zeros becomes an integer (unless it's beyond the safe range), true
 * or false a boolean, and everything else, decimals included, text.
 */
export function dashboardValue(typed: string): FeatureStateValue {
  if (/^-?(0|[1-9]\d*)$/.test(typed)) {
    const number = parseInt(typed, 10);
    return Number.isSafeInteger(number) ? number : typed;
  }
  if (typed === 'true') return true;
  if (typed === 'false') return false;
  return typed;
}
