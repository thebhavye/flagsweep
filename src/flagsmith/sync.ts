import type { AuditResult, FlagStatus } from '../analyze/classify.js';
import type { FlagsmithClient } from './client.js';
import type { Feature, Tag } from './types.js';

/**
 * Open-source Flagsmith can't apply its own STALE tag (the API makes a tag's
 * type read-only and nothing in the OSS image applies it), so Flagsweep
 * keeps a normal tag in sync instead. It shows on each flag in the dashboard
 * and can be filtered on there.
 */
export const STALE_TAG = { label: 'flagsweep: remove', color: '#F5A623', description: 'Flagsweep found this flag safe to remove from code: stale, or its experiment has a winner.' };

const TAGGED: ReadonlySet<FlagStatus> = new Set(['stale', 'concluded']);

export interface TagPlan {
  tag: Tag | undefined;
  add: Feature[];
  remove: Feature[];
}

/** Which flags gain or lose the tag so it matches the audit. Reads only. */
export async function planStaleTags(client: FlagsmithClient, projectId: number, audit: AuditResult, features: Feature[]): Promise<TagPlan> {
  const tag = (await client.listTags(projectId)).find((t) => t.label === STALE_TAG.label);
  const shouldHave = new Set(audit.flags.filter((f) => TAGGED.has(f.status)).map((f) => f.featureId));
  const add: Feature[] = [];
  const remove: Feature[] = [];
  for (const feature of features) {
    if (feature.is_archived) continue;
    const has = tag !== undefined && feature.tags.includes(tag.id);
    if (shouldHave.has(feature.id) && !has) add.push(feature);
    if (!shouldHave.has(feature.id) && has) remove.push(feature);
  }
  return { tag, add, remove };
}

export async function applyStaleTags(client: FlagsmithClient, projectId: number, plan: TagPlan): Promise<void> {
  const tag = plan.tag ?? (await client.createTag(projectId, STALE_TAG));
  for (const feature of plan.add) await client.updateFeature(projectId, feature.id, { tags: [...feature.tags, tag.id] });
  for (const feature of plan.remove) await client.updateFeature(projectId, feature.id, { tags: feature.tags.filter((t) => t !== tag.id) });
}

/** Archive a flag. Reversible from the dashboard or by PATCHing `is_archived: false`. */
export async function archiveFeature(client: FlagsmithClient, projectId: number, feature: Feature): Promise<Feature> {
  return client.updateFeature(projectId, feature.id, { is_archived: true });
}
