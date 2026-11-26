const { Flagsmith } = require('@flagsmith/nodejs');
const { FLAGS } = require('./flags');

const LIMIT_FLAG = 'max_items';

async function handler(req) {
  const flags = await flagsmith.getIdentityFlags(req.user.id);
  const limit = flags.getFeatureValue(LIMIT_FLAG);
  if (flags.isFeatureEnabled('search_v2')) return search(limit);
  return flags.getFlag(`legacy_${'banner'}`);
}
module.exports = { handler };
