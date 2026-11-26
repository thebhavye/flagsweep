import { layout } from './layout.mjs';

export function checkoutPage() {
  return layout('Checkout', `
<h1>Checkout</h1>
<div class="card">
  <div class="row"><span>Halo desk lamp</span><span>$129</span></div>
  <div class="row"><strong>Total</strong><strong>$129</strong></div>
  <p class="muted">Demo shop: no payment is taken.</p>
  <form method="post" action="/order"><button>Place order</button></form>
</div>`);
}

export function thanksPage() {
  return layout('Thank you', `
<h1>Thank you!</h1>
<p>Your Halo desk lamp is on its way. <a href="/">Back to the shop</a></p>`);
}
