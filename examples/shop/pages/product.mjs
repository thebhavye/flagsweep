import { buyButton, layout } from './layout.mjs';

/** The product page: where new shoppers land. */
export async function productPage(flagsmith, shopper) {
  // getExperimentFlag() enrols the shopper and records the exposure Flagsmith's results count.
  const button = await flagsmith.getExperimentFlag('buy_button', shopper);
  return layout('Halo desk lamp', `
<section class="product">
  <div class="photo" role="img" aria-label="A brass desk lamp with a warm glow"></div>
  <div>
    <p class="muted">Lighting</p>
    <h1>Halo desk lamp</h1>
    <p>Spun brass, a dimmable warm LED, and a weighted base that stays put. Made to order in small batches.</p>
    <p class="price">$129</p>
    ${buyButton(button.value)}
  </div>
</section>`);
}
