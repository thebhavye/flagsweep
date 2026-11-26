import { useNumberFlagValue } from '@openfeature/react-sdk';

/** Shown on the cart page. Reads the same flag the pricing service charges with. */
export function DiscountBanner() {
  const percent = useNumberFlagValue('discount_percent', 0);
  if (percent === 0) return null;
  return <p className="banner">{percent}% off your order</p>;
}
