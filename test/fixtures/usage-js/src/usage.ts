import flagsmith from '@flagsmith/flagsmith';

enum Plan {
  Pro = 'pro',
}
const LIMIT = 25 as const;

export function direct() {
  if (flagsmith.getValue('plan') === 'pro') return 1;
  if (flagsmith.getValue('max_items') == '25') return 2;
  return 0;
}

export function throughConstants() {
  const plan = flagsmith.getValue('plan');
  if (plan !== Plan.Pro) return 'free';
  return flagsmith.getValue('max_items') === LIMIT ? 'limit' : 'other';
}

export function flagObjects() {
  const flag = flagsmith.getExperimentFlag('checkout_button');
  const label = flag?.value === 'buy-now' ? 'Buy now' : 'Checkout';
  if (flag?.enabled && flag.variant !== 'control') console.log('treatment');
  const { value: theme } = flagsmith.getExperimentFlag('theme');
  switch (theme) {
    case 'dark':
      return label + ' dark';
    case 'light':
      return label;
  }
  return ['eu', 'us'].includes(flagsmith.getValue('region')) ? label : '';
}

export function notCertain(other: string) {
  let changing = flagsmith.getValue('plan');
  changing = 'x';
  // Neither is recorded: a variable on the other side, and a reassigned let.
  return flagsmith.getValue('plan') === other || changing === 'enterprise';
}
