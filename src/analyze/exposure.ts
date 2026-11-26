// Reads of an experiment's flag that Flagsmith's results never see.
//
// Flagsmith counts an identity in an experiment only once it has a
// `$flag_exposure` event for the flag, and counts its conversions only after
// that first exposure (experimentation/results_query.py `exposures_cte` and
// the `m.timestamp >= e.first_exposure` condition). Only some SDK reads send
// that event, verified in each SDK's source and on a live instance (of 400
// shoppers shown a variant, half through getFeatureValue(), Flagsmith counted
// 200):
//
//   sends it:  getExperimentFlag() (browser, Node), useExperiment() (React),
//              get_experiment_flag() (Python), and trackExposureEvent() /
//              track_exposure_event() called by hand
//   doesn't:   getValue, hasFeature, useFlags, getFeatureValue, getFlag,
//              get_feature_value, get_flag, and OpenFeature reads, unless the
//              provider's FlagsmithExposureHook is attached (the browser
//              provider's to the client; the Python provider's at the call
//              site or to a client, so a read in a file using it counts)
//
// So a page that shows the variant through a plain read leaves its users out
// of the results: they see the change, they convert or don't, and the
// experiment never knows. If that page's users behave differently (another
// platform, another step of the funnel), the winner Flagsmith picks is the
// winner for someone else.

import type { FlagReference, Wrapper } from '../scan/types.js';
import type { Mismatch } from './mismatch.js';

/** SDK calls that record an exposure. */
export const EXPOSING_METHODS: ReadonlySet<string> = new Set([
  'getExperimentFlag',
  'useExperiment',
  'get_experiment_flag',
  'trackExposureEvent',
  'track_exposure_event',
]);

/** Read kinds that can show a variant. Whether a flag is enabled is the same in every variant. */
const SHOWS_VARIANT = new Set<FlagReference['read']>(['value', 'flag', 'flags', 'value_or_default']);

export interface ExposureOptions {
  /** Wrappers found by the scan, so a wrapper of getExperimentFlag() counts as exposing. */
  wrappers: Wrapper[];
  /** The browser OpenFeature provider's FlagsmithExposureHook is installed somewhere. */
  exposureHook: boolean;
}

/** Whether a call (an SDK method or a wrapper of one) records an exposure. */
export function recordsExposure(ref: Pick<FlagReference, 'method' | 'runtime' | 'hooked'>, options: ExposureOptions): boolean {
  if (ref.runtime === 'web' && options.exposureHook) return true;
  if (ref.hooked) return true;
  let method = ref.method;
  for (let depth = 0; depth < 6; depth++) {
    if (EXPOSING_METHODS.has(method)) return true;
    const wrapper = options.wrappers.find((w) => w.name === method);
    if (!wrapper) return false;
    method = wrapper.wraps;
  }
  return false;
}

/**
 * Reads that show the experiment's variant without recording an exposure.
 * A file that records the exposure itself for this flag (getExperimentFlag
 * or trackExposureEvent anywhere in it) is trusted to do so where it shows it.
 */
export function unexposedReads(references: FlagReference[], options: ExposureOptions): FlagReference[] {
  const covered = new Set(references.filter((r) => recordsExposure(r, options)).map((r) => r.file));
  return references.filter((r) => SHOWS_VARIANT.has(r.read) && !recordsExposure(r, options) && !covered.has(r.file));
}

/** One finding per unexposed read, for an experiment that is still collecting data. */
export function exposureMismatches(references: FlagReference[], experiment: string, options: ExposureOptions): Mismatch[] {
  return unexposedReads(references, options).map((ref) => ({
    kind: 'exposure' as const,
    file: ref.file,
    line: ref.line,
    message: `Shows this flag's variant with ${ref.method}(), which records no exposure. Flagsmith counts only exposed users, so everyone who sees the variant here is left out of experiment "${experiment}": their conversions never reach the results.`,
    hint: ref.language === 'python'
      ? ref.runtime === 'python'
        ? 'Attach FlagsmithExposureHook to this evaluation (FlagEvaluationOptions(hooks=[hook])), or read it with get_experiment_flag().'
        : 'Read it with get_experiment_flag() where the variant is shown, or call track_exposure_event().'
      : ref.runtime
        ? 'Install FlagsmithExposureHook on the OpenFeature client, or read it with getExperimentFlag() / useExperiment() where the variant is shown.'
        : 'Read it with getExperimentFlag() (useExperiment() in React) where the variant is shown, or call trackExposureEvent().',
    units: [`exposure:${ref.file}:${ref.line}`],
  }));
}
