import flagsmith from '@flagsmith/flagsmith';

/** The cart page's own checkout button, with the same copy as the product page's. */
export function CartFooter({ onBuy }: { onBuy(): void }) {
  const label = flagsmith.getValue('checkout_button') === 'buy_now' ? 'Buy now' : 'Checkout';
  return <button onClick={onBuy}>{label}</button>;
}
