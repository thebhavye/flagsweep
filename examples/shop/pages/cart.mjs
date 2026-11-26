import { buyButton, layout } from './layout.mjs';

/** The cart page: where returning shoppers land, from the "you left something in your cart" email. */
export async function cartPage(flagsmith, shopper) {
  // Same button, same copy as the product page. getExperimentFlag() records the
  // exposure, so shoppers who only see the button here count in the results.
  const label = (await flagsmith.getExperimentFlag('buy_button', shopper)).value;
  return layout('Your cart', `
<h1>Your cart</h1>
<div class="card">
  <div class="row"><span>Halo desk lamp</span><span>$129</span></div>
  <div class="row"><span class="muted">Shipping</span><span class="muted">Free</span></div>
  <div class="row"><strong>Total</strong><strong>$129</strong></div>
  <p></p>
  ${buyButton(label)}
</div>`);
}
