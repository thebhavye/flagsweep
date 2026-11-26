// Simulated shoppers, browsing the real shop over HTTP: each one gets a cookie
// (so a Flagsmith identity), lands on a page, sees whichever button the shop
// served, and clicks and buys with the probabilities below.
//
// The probabilities are the simulation's ground truth, set here in advance,
// so we know what a correct experiment should report:
//
//   new shoppers (60%) land on the product page. "Buy now" works better for
//   them: 20% → 27% click it.
//   returning shoppers (40%) come back to their cart from a reminder email.
//   They're nearly decided and want to review the order; "Buy now" rushes
//   them: 60% → 48% click it.
//
// Half of the shoppers who click go on to place the order. Across everyone,
// that makes "Buy now" slightly *worse*: 36.0% → 35.4% click, 18.0% → 17.7% buy.

export const SHARE_RETURNING = 0.4;
export const CLICK_RATE = {
  new: { checkout: 0.20, buy_now: 0.27 },
  returning: { checkout: 0.60, buy_now: 0.48 },
};
export const PURCHASE_AFTER_CLICK = 0.5;

/** How the shop tells simulated shoppers from real visitors: it lets them in only when SHOP_ALLOW_SIMULATOR=1. */
const AGENT = { 'user-agent': 'lumen-simulator' };

/** The true rates across all shoppers, for comparing with what the experiment reports. */
export function truth() {
  const click = (v) => (1 - SHARE_RETURNING) * CLICK_RATE.new[v] + SHARE_RETURNING * CLICK_RATE.returning[v];
  const rates = { checkout: click('checkout'), buy_now: click('buy_now') };
  return {
    click: rates,
    purchase: { checkout: rates.checkout * PURCHASE_AFTER_CLICK, buy_now: rates.buy_now * PURCHASE_AFTER_CLICK },
    lift: rates.buy_now / rates.checkout - 1,
  };
}

// Deterministic draws per shopper and purpose (Mulberry32), so a run's
// shoppers behave the same way whatever order their requests finish in.
function random(i, salt) {
  let t = (Math.imul(i + 1, 0x6d2b79f5) ^ salt) | 0;
  t = Math.imul(t ^ (t >>> 15), 1 | t);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Send `count` shoppers through the shop at `base`. Returns what they saw and did. */
export async function sendShoppers(base, count, { concurrency = 20, onProgress } = {}) {
  const tally = {};
  const bump = (segment, variant, key) => {
    tally[segment] ??= {};
    tally[segment][variant] ??= { saw: 0, clicked: 0, bought: 0 };
    tally[segment][variant][key]++;
  };

  async function shopper(i) {
    const segment = random(i, 0x5e9) < SHARE_RETURNING ? 'returning' : 'new';
    const landing = await fetch(base + (segment === 'new' ? '/' : '/cart'), { redirect: 'manual', headers: AGENT });
    const cookie = (landing.headers.get('set-cookie') ?? '').split(';')[0];
    const page = await landing.text();
    const variant = /data-variant="(\w+)"/.exec(page)?.[1];
    if (!variant || !(variant in CLICK_RATE[segment])) throw new Error(`No experiment button on ${segment === 'new' ? '/' : '/cart'}`);
    bump(segment, variant, 'saw');
    if (random(i, 0xc11c) >= CLICK_RATE[segment][variant]) return;
    bump(segment, variant, 'clicked');
    await (await fetch(base + '/buy', { method: 'POST', headers: { ...AGENT, cookie }, redirect: 'manual' })).arrayBuffer();
    if (random(i, 0xb0b) >= PURCHASE_AFTER_CLICK) return;
    bump(segment, variant, 'bought');
    await (await fetch(base + '/order', { method: 'POST', headers: { ...AGENT, cookie }, redirect: 'manual' })).arrayBuffer();
  }

  for (let start = 0; start < count; start += concurrency) {
    await Promise.all(Array.from({ length: Math.min(concurrency, count - start) }, (_, k) => shopper(start + k)));
    onProgress?.(Math.min(start + concurrency, count), count);
  }
  return tally;
}
