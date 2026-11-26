import flagsmith from '@flagsmith/flagsmith';
import { useFlags, useExperiment } from '@flagsmith/flagsmith/react';
import { NEW_CHECKOUT, Flag, FLAGS, PAGE_FLAGS } from './flags';

export function Checkout({ beta }: { beta: boolean }) {
  const { promo_strip } = useFlags([...PAGE_FLAGS, 'legacy_banner']);
  const experiment = useExperiment('checkout_button');
  if (flagsmith.hasFeature(NEW_CHECKOUT)) {
    return <NewCheckout color={flagsmith.getValue(FLAGS.banner)} />;
  }
  const mode = flagsmith.hasFeature(Flag.DarkMode) ? 'dark' : 'light';
  const which = flagsmith.hasFeature(beta ? 'beta_a' : 'beta_b');
  const all = flagsmith.getAllFlags().legacy_banner;
  return <Old mode={mode} which={which} all={all} promo={promo_strip} exp={experiment} />;
}

export function dynamic(name: string) {
  return flagsmith.hasFeature(`beta_${name}`);
}
