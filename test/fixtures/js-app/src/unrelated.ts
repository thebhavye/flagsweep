// Generic method names on non-Flagsmith objects must not count.
const store = new Map<string, string>();
export const config = { getValue: (k: string) => store.get(k) };
export const v = config.getValue('not_a_flag');
export const has = (x: { hasFeature(n: string): boolean }) => x.hasFeature('also_not_a_flag');
// A receiver named like a flag source is evidence even without an import.
export const fromFlags = (featureFlags: any) => featureFlags.getValue('via_receiver');
