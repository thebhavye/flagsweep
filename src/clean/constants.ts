import type { FeatureStateValue } from '../flagsmith/types.js';

/**
 * Values the codemod introduced, written into the code as marker
 * identifiers (`__flagsweep_3__`) until the end.
 *
 * Simplification only folds expressions involving a marker, so code the flag
 * never touched, like a developer's own `if (true)`, is left alone. Markers
 * are valid identifiers, so every intermediate text still parses.
 */
export class Constants {
  private readonly values: FeatureStateValue[] = [];

  constructor(private readonly quote: "'" | '"' = "'") {}

  marker(value: FeatureStateValue): string {
    this.values.push(value);
    return `__flagsweep_${this.values.length - 1}__`;
  }

  /** The value behind a marker identifier, or undefined if the name isn't one. */
  lookup(name: string): { value: FeatureStateValue } | undefined {
    const match = /^__flagsweep_(\d+)__$/.exec(name);
    if (!match) return undefined;
    const index = Number(match[1]);
    return index < this.values.length ? { value: this.values[index]! } : undefined;
  }

  /** Replace every remaining marker with its literal. */
  finalise(text: string): string {
    return text.replace(/__flagsweep_(\d+)__/g, (whole, index: string) => {
      const value = this.values[Number(index)];
      return value === undefined ? whole : literal(value, this.quote);
    });
  }
}

export function literal(value: FeatureStateValue, quote: "'" | '"' = "'"): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const escaped = value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    return quote + escaped.split(quote).join(`\\${quote}`) + quote;
  }
  return String(value);
}

export function truthy(value: FeatureStateValue): boolean {
  return Boolean(value);
}
