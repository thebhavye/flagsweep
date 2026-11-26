// Flagsmith SDK calls that read a flag by name, per language.
// Method names come from the SDK docs (docs.flagsmith.com/clients and
// /experimentation/run-an-experiment).

/** What a call returns, which decides how the codemod can replace it. */
export type ReadKind =
  /** Returns whether the flag is enabled: `hasFeature`, `isFeatureEnabled`. */
  | 'enabled'
  /** Returns the flag's value: `getValue`, `getFeatureValue`. */
  | 'value'
  /** Returns a flag object with `.enabled` and `.value`. */
  | 'flag'
  /** Takes a list of names, returns an object keyed by name: `useFlags`. */
  | 'flags'
  /** Records an exposure only; returns nothing useful. */
  | 'exposure'
  /**
   * OpenFeature typed reads, `get_string_value(key, default)`: the flag's
   * value when it's enabled and of the requested type, otherwise the
   * caller's default. Verified against Flagsmith's OpenFeature provider
   * (openfeature_flagsmith/provider.py): a disabled flag raises, and
   * OpenFeature then returns the default.
   */
  | 'value_or_default';

/** The type an OpenFeature typed read requests. JS has one `number`; Python splits integer and float. */
export type ValueType = 'string' | 'integer' | 'float' | 'number' | 'object';

/**
 * Which Flagsmith OpenFeature provider resolves a read. They convert values
 * differently, measured against a live Flagsmith (test/fixtures/flagsmith/sdk-matrix.json):
 * - `python`: openfeature-provider-flagsmith. Exact isinstance checks; disabled → default.
 * - `node`: @openfeature/flagsmith-provider. parseFloat for numbers ("1,000" → 1); disabled → default.
 * - `web`: @openfeature/flagsmith-client-provider (web and React SDKs). Number() for numbers;
 *   values are returned even when the flag is disabled.
 * - `js`: a JS read whose provider couldn't be told from the imports or dependencies.
 */
export type OpenFeatureRuntime = 'python' | 'node' | 'web' | 'js';

export interface SdkMethod {
  name: string;
  read: ReadKind;
  /** Position of the flag-name argument. */
  argIndex: number;
  /**
   * Generic names (`getValue`, `getFlag`, `hasFeature`) are common in other
   * libraries, so they only count as Flagsmith reads with supporting
   * evidence: the file imports a Flagsmith package, or the receiver's name
   * mentions "flag".
   */
  generic: boolean;
  /**
   * For a wrapper found in the scanned code: the declaration calls must
   * resolve to. Matching on the declaration, not the name, keeps an
   * unrelated function with the same name from counting.
   */
  declaration?: unknown;
  /** For `value_or_default`: the requested type, and where the default argument is. */
  valueType?: ValueType;
  defaultIndex?: number;
  /** OpenFeature reads count with evidence of OpenFeature, not of the Flagsmith SDK. */
  openfeature?: boolean;
  /** The provider, when the method itself says (the React hooks are web only). */
  runtime?: OpenFeatureRuntime;
}

export const JS_METHODS: readonly SdkMethod[] = [
  // @flagsmith/flagsmith (browser, React Native, SSR)
  { name: 'hasFeature', read: 'enabled', argIndex: 0, generic: true },
  { name: 'getValue', read: 'value', argIndex: 0, generic: true },
  { name: 'getExperimentFlag', read: 'flag', argIndex: 0, generic: false },
  { name: 'trackExposureEvent', read: 'exposure', argIndex: 0, generic: false },
  // @flagsmith/flagsmith/react
  { name: 'useFlags', read: 'flags', argIndex: 0, generic: false },
  { name: 'useExperiment', read: 'flag', argIndex: 0, generic: false },
  // @flagsmith/nodejs: the Flags object
  { name: 'isFeatureEnabled', read: 'enabled', argIndex: 0, generic: false },
  { name: 'getFeatureValue', read: 'value', argIndex: 0, generic: false },
  { name: 'getFlag', read: 'flag', argIndex: 0, generic: true },
  // OpenFeature server and web SDKs with a Flagsmith provider: client.getNumberValue(key, default).
  // A boolean read is the flag's enabled state with both providers' defaults.
  { name: 'getBooleanValue', read: 'enabled', argIndex: 0, generic: true, openfeature: true },
  { name: 'getStringValue', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'string', defaultIndex: 1 },
  { name: 'getNumberValue', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'number', defaultIndex: 1 },
  { name: 'getObjectValue', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'object', defaultIndex: 1 },
  // @openfeature/react-sdk hooks, which run on the web provider.
  { name: 'useBooleanFlagValue', read: 'enabled', argIndex: 0, generic: false, openfeature: true, runtime: 'web' },
  { name: 'useStringFlagValue', read: 'value_or_default', argIndex: 0, generic: false, openfeature: true, valueType: 'string', defaultIndex: 1, runtime: 'web' },
  { name: 'useNumberFlagValue', read: 'value_or_default', argIndex: 0, generic: false, openfeature: true, valueType: 'number', defaultIndex: 1, runtime: 'web' },
  { name: 'useObjectFlagValue', read: 'value_or_default', argIndex: 0, generic: false, openfeature: true, valueType: 'object', defaultIndex: 1, runtime: 'web' },
];

export const PYTHON_METHODS: readonly SdkMethod[] = [
  { name: 'is_feature_enabled', read: 'enabled', argIndex: 0, generic: false },
  { name: 'get_feature_value', read: 'value', argIndex: 0, generic: false },
  { name: 'get_flag', read: 'flag', argIndex: 0, generic: true },
  { name: 'get_experiment_flag', read: 'flag', argIndex: 0, generic: false },
  { name: 'track_exposure_event', read: 'exposure', argIndex: 0, generic: false },
  // OpenFeature with Flagsmith's provider (how Flagsmith's own backend reads
  // its flags). With the provider's defaults, a boolean read returns whether
  // the flag is enabled; typed reads return the value, or the default.
  { name: 'get_boolean_value', read: 'enabled', argIndex: 0, generic: true, openfeature: true },
  { name: 'get_string_value', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'string', defaultIndex: 1 },
  { name: 'get_integer_value', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'integer', defaultIndex: 1 },
  { name: 'get_float_value', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'float', defaultIndex: 1 },
  { name: 'get_object_value', read: 'value_or_default', argIndex: 0, generic: true, openfeature: true, valueType: 'object', defaultIndex: 1 },
];

/** Module specifiers that mark a JS/TS file as using Flagsmith. */
export const JS_FLAGSMITH_MODULE = /(^|\/)(@flagsmith\/|flagsmith($|[-/])|react-native-flagsmith|flagsmith-nodejs|flagsmith-es)/;

/** OpenFeature JS packages, and the provider each implies. */
export const JS_OPENFEATURE_MODULES: readonly [RegExp, OpenFeatureRuntime][] = [
  [/^@openfeature\/(web-sdk|react-sdk|angular-sdk|flagsmith-client-provider)$/, 'web'],
  [/^@openfeature\/(server-sdk|nestjs-sdk|flagsmith-provider)$/, 'node'],
  [/^@openfeature\//, 'js'],
];

/** Receiver names that count as evidence for an OpenFeature method without an import. */
export const OPENFEATURE_RECEIVER = /openfeature|flag|feature/i;

/** Receiver names that count as evidence for a generic method. */
export const FLAG_RECEIVER = /flag/i;
