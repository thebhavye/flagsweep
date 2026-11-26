import { Flagsmith } from '@flagsmith/nodejs';

const LIMIT_FLAG = 'max_items';

export async function list(flagsmith: Flagsmith, userId: string) {
  const flags = await flagsmith.getIdentityFlags(userId);
  const limit = flags.getFeatureValue(LIMIT_FLAG);
  if (!flags.isFeatureEnabled('search_v2')) {
    return legacySearch(limit);
  } else {
    return search(limit);
  }
}

export function debug() {
  // A developer's own constant condition: Flagsweep leaves it alone.
  if (true) {
    console.log('debug');
  }
}

export async function recommendations(flagsmith: Flagsmith, userId: string) {
  const flags = await flagsmith.getIdentityFlags(userId);
  if (flags.isFeatureEnabled('serch_v2')) {
    return personalised(userId);
  }
  return popular();
}
