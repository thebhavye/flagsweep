import type { OpenFeatureRuntime, ReadKind, ValueType } from './catalog.js';

export type { OpenFeatureRuntime, ReadKind, ValueType };

/** A value code can compare a flag's value with. Flagsmith serves strings, integers and booleans. */
export type Literal = string | number | boolean | null;

/**
 * Code comparing the flag's value with a literal: `flag.value === 'buy_now'`,
 * `case 'buy_now':`, `value in ("a", "b")`. Recorded so the audit can check
 * the literal against every value Flagsmith can actually serve.
 */
export interface Comparison {
  value: Literal;
  /**
   * `strict`: JS `===`/`!==`, `switch`, `includes`. `loose`: JS `==`/`!=`.
   * `python`: Python `==`, `!=`, `in`, `match`. `identity`: Python `is` with
   * None, True or False. They differ on `25 == "25"` and `1 == True`.
   */
  semantics: 'strict' | 'loose' | 'python' | 'identity';
  /** 1-based line of the comparison. */
  line: number;
  /**
   * `variant`: the comparison is on an experiment flag's `.variant`, the key
   * of the variant the identity was bucketed into ("control" for control),
   * not on its value.
   */
  subject?: 'variant';
}

export type Language = 'typescript' | 'javascript' | 'python';

/**
 * How the flag name was worked out:
 * - `literal`: written inline, `hasFeature('x')`
 * - `constant`: through a constant, enum member or `as const` object, possibly in another file
 * - `union`: the argument can be one of several known names, `hasFeature(a ? 'x' : 'y')`
 */
export type Resolution = 'literal' | 'constant' | 'union';

export interface Location {
  /** Path relative to the scan root, with forward slashes. */
  file: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
}

export interface FlagReference extends Location {
  flag: string;
  language: Language;
  method: string;
  read: ReadKind;
  resolution: Resolution;
  /** The source line, trimmed, for reports. */
  snippet: string;
  /** For value reads: literals the code compares the value with. */
  compared?: Comparison[];
  /** OpenFeature typed reads: the type requested. Any other type makes the read return its default. */
  expects?: ValueType;
  /** OpenFeature typed reads: the default argument, when it's a literal. */
  fallback?: Literal;
  /** OpenFeature reads: which Flagsmith provider resolves them. */
  runtime?: OpenFeatureRuntime;
  /** A Python OpenFeature read in a file that uses FlagsmithExposureHook, so it records exposures. */
  hooked?: boolean;
}

/** An SDK read whose flag name can't be known statically, such as `hasFeature(name)`. */
export interface DynamicReference extends Location {
  language: Language;
  method: string;
  expression: string;
  snippet: string;
}

/** A function in the scanned code that reads a flag named by its own parameter. */
export interface Wrapper {
  name: string;
  read: ReadKind;
  argIndex: number;
  /** The SDK method or wrapper it calls. */
  wraps: string;
  /** Inherited from a typed OpenFeature read it wraps. */
  valueType?: ValueType;
  file: string;
  line: number;
}

export interface ScanResult {
  root: string;
  files: number;
  references: FlagReference[];
  dynamic: DynamicReference[];
  /** Wrapper functions found automatically; calls to them count as flag reads. */
  wrappers: Wrapper[];
  /** The browser OpenFeature provider's FlagsmithExposureHook is installed, so web OpenFeature reads record exposures. */
  exposureHook?: boolean;
  /** SDK setup that stops experiments measuring: events off, events sent to Cloud, identities made up per call. */
  setup?: import('../analyze/setup.js').SetupFinding[];
  /** Files that failed to parse, with the reason. Never silently dropped. */
  errors: { file: string; message: string }[];
}
