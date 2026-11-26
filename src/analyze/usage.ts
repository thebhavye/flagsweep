// Runtime evidence: how often each flag is actually evaluated, from Flagsmith's
// own flag analytics (SDKs with analytics enabled report every evaluation).
//
// Static analysis says where code *could* read a flag. Evaluation counts say
// whether anything *did*. Together:
//   - not read in this repository, but evaluated → another service reads it:
//     not unused, and never archived by Flagsweep
//   - not read anywhere and evaluated 0 times → unused, with proof
//   - read here but evaluated 0 times in production → that code may never run
//
// A zero is only evidence in an environment where some flag was evaluated:
// otherwise the SDKs there may simply not report analytics.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature } from '../flagsmith/types.js';

export const USAGE_PERIOD_DAYS = 30;

export interface UsageData {
  periodDays: number;
  /** environment id → feature id → evaluations in the period. Only what was fetched. */
  counts: Map<number, Map<number, number>>;
  /** Environments where at least one flag was evaluated, so a zero there means something. */
  reporting: Set<number>;
}

export interface UsageRequest {
  /** Which flags to fetch in which environment. */
  pairs: { feature: Feature; environment: Environment }[];
  /** A JSON file results are cached in, for an hour (Flagsmith updates the counts hourly). */
  cacheFile?: string;
  /** Calls made beyond the rate limit wait this long between them. Tests pass 0. */
  spacingMs?: number;
  onProgress?: (done: number, total: number) => void;
  now?: number;
}

const CACHE_MS = 60 * 60 * 1000;
/** Flagsmith allows 5 requests a minute on this endpoint: after a burst of 5, one every 12.5 s. */
const BURST = 5;
const SPACING_MS = 12_500;

interface CacheFile {
  entries: Record<string, { count: number; at: number }>;
}

export async function fetchUsage(client: FlagsmithClient, projectId: number, request: UsageRequest): Promise<UsageData> {
  const now = request.now ?? Date.now();
  const spacing = request.spacingMs ?? SPACING_MS;
  const cache: CacheFile = readCache(request.cacheFile);
  const counts = new Map<number, Map<number, number>>();
  let calls = 0;
  let done = 0;
  for (const { feature, environment } of request.pairs) {
    const key = `${projectId}/${environment.id}/${feature.id}/${USAGE_PERIOD_DAYS}`;
    const cached = cache.entries[key];
    let count: number;
    if (cached && now - cached.at < CACHE_MS) {
      count = cached.count;
    } else {
      if (calls >= BURST && spacing > 0) await new Promise((r) => setTimeout(r, spacing));
      calls++;
      const days = await client.getEvaluationData(projectId, feature.id, environment.id, USAGE_PERIOD_DAYS);
      count = days.reduce((sum, d) => sum + (d.count ?? 0), 0);
      cache.entries[key] = { count, at: now };
    }
    const byFeature = counts.get(environment.id) ?? new Map<number, number>();
    byFeature.set(feature.id, count);
    counts.set(environment.id, byFeature);
    request.onProgress?.(++done, request.pairs.length);
  }
  writeCache(request.cacheFile, cache);
  const reporting = new Set([...counts].filter(([, byFeature]) => [...byFeature.values()].some((c) => c > 0)).map(([id]) => id));
  return { periodDays: USAGE_PERIOD_DAYS, counts, reporting };
}

/** Evaluations of a flag per environment where it was fetched. */
export function usageOf(usage: UsageData, featureId: number, environments: Environment[]): { environment: Environment; count: number; reporting: boolean }[] {
  const out: { environment: Environment; count: number; reporting: boolean }[] = [];
  for (const environment of environments) {
    const count = usage.counts.get(environment.id)?.get(featureId);
    if (count === undefined) continue;
    out.push({ environment, count, reporting: usage.reporting.has(environment.id) });
  }
  return out;
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

function readCache(file: string | undefined): CacheFile {
  if (!file || !existsSync(file)) return { entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as CacheFile;
    return parsed && typeof parsed.entries === 'object' ? parsed : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

function writeCache(file: string | undefined, cache: CacheFile): void {
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(cache));
  } catch {
    // a cache that can't be written only costs a refetch
  }
}
