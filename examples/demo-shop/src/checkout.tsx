import flagsmith from '@flagsmith/flagsmith';
import { useExperiment, useFlags } from '@flagsmith/flagsmith/react';
import { NEW_CHECKOUT } from './flags';
import { LegacyCheckout } from './legacy';
import { NewCheckout } from './new';
import { Logo, PromoStrip } from './ui';

export function Checkout({ cart }: { cart: Cart }) {
  if (flagsmith.hasFeature(NEW_CHECKOUT)) {
    // Totals come from the new pricing service.
    const total = cart.total();
    return <NewCheckout total={total} />;
  }
  const legacyTotal = cart.legacyTotal();
  return <LegacyCheckout total={legacyTotal} />;
}

export function CheckoutButton({ onBuy }: { onBuy(): void }) {
  const flag = useExperiment('checkout_button');
  const label = flag?.value === 'buy_now' ? 'Buy now' : 'Checkout';
  return <button onClick={onBuy}>{label}</button>;
}

export function Header() {
  const { promo_strip, dark_mode } = useFlags(['promo_strip', 'dark_mode']);
  return (
    <header className={dark_mode.enabled ? 'dark' : 'light'}>
      {promo_strip.enabled && <PromoStrip text={promo_strip.value} />}
      <Logo />
    </header>
  );
}
