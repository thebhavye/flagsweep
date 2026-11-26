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
  // Developer's own constant condition: not the flag's business, must stay.
  if (true) {
    console.log('debug');
  }
}
