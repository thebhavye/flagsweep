import type { ResultsPayload } from '../flagsmith/types.js';

export const CONTROL = 'control';

export type ExperimentVerdict =
  | { kind: 'winner'; variant: string; chanceToWin: number; lift: number | null; metricId: number }
  | { kind: 'inconclusive'; reason: string; bestVariant?: string; bestChance?: number }
  | { kind: 'untrustworthy'; reason: string };

export interface VerdictOptions {
  /** Chance to win a variant needs before it is shipped. Default 0.95. */
  threshold?: number;
  /**
   * Sample ratio mismatch cut-off. Below this p-value the traffic split is
   * broken and no variant can be trusted. Default 0.001, the convention
   * Flagsmith's own stats module documents.
   */
  srmAlpha?: number;
  /** Which metric decides. Default: the first one attached to the experiment. */
  metricId?: number;
}

/**
 * Decide whether an experiment's results name a variant to ship.
 *
 * Flagsmith reports, per metric, each treatment's `chance_to_win` against
 * control, already flipped for lower-is-better metrics. That's a pairwise
 * comparison with control, so:
 * - a treatment wins when it alone clears the threshold;
 * - two treatments both clearing it is reported as inconclusive, because
 *   beating control doesn't say which of them is better;
 * - control wins when every treatment is at or below 1 - threshold, which
 *   needs a result for every treatment.
 */
export function decideWinner(payload: ResultsPayload | null | undefined, options: VerdictOptions = {}): ExperimentVerdict {
  const threshold = options.threshold ?? 0.95;
  const srmAlpha = options.srmAlpha ?? 0.001;

  if (!payload) return { kind: 'inconclusive', reason: 'no results computed yet' };
  if (payload.srm_p_value !== null && payload.srm_p_value < srmAlpha) {
    return {
      kind: 'untrustworthy',
      reason: `sample ratio mismatch (p=${payload.srm_p_value.toExponential(2)}): traffic didn't split as configured`,
    };
  }

  const metric = options.metricId === undefined
    ? payload.metrics[0]
    : payload.metrics.find((m) => m.metric_id === options.metricId);
  if (!metric) return { kind: 'inconclusive', reason: options.metricId === undefined ? 'experiment has no metrics' : `metric ${options.metricId} not in results` };

  const treatments = Object.entries(metric.inference);
  if (treatments.length === 0) return { kind: 'inconclusive', reason: 'no treatment variant has data yet' };

  const missing = treatments.filter(([, inference]) => inference === null).map(([key]) => key);
  const scored = treatments
    .filter((entry): entry is [string, NonNullable<(typeof entry)[1]>] => entry[1] !== null)
    .sort((a, b) => b[1].chance_to_win - a[1].chance_to_win);

  const winners = scored.filter(([, inference]) => inference.chance_to_win >= threshold);
  if (winners.length === 1) {
    const [variant, inference] = winners[0]!;
    return { kind: 'winner', variant, chanceToWin: inference.chance_to_win, lift: inference.lift, metricId: metric.metric_id };
  }
  if (winners.length > 1) {
    return {
      kind: 'inconclusive',
      reason: `${winners.map(([k]) => k).join(' and ')} all beat control; results don't say which of them is best`,
    };
  }

  if (missing.length === 0 && scored.every(([, inference]) => inference.chance_to_win <= 1 - threshold)) {
    // Control's chance is 1 - the best treatment's chance against it.
    const best = scored[0]![1];
    return { kind: 'winner', variant: CONTROL, chanceToWin: 1 - best.chance_to_win, lift: null, metricId: metric.metric_id };
  }

  const best = scored[0];
  return {
    kind: 'inconclusive',
    reason: missing.length > 0
      ? `not enough data yet for ${missing.join(', ')}`
      : `best is ${best![0]} at ${(best![1].chance_to_win * 100).toFixed(1)}%, below the ${(threshold * 100).toFixed(0)}% threshold`,
    bestVariant: best?.[0],
    bestChance: best?.[1].chance_to_win,
  };
}
