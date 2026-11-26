import flagsmith from '@flagsmith/flagsmith';

// How many codebases read flags: through their own helpers.
export const Utils = {
  isOn(key: string) {
    return flagsmith.hasFeature(key);
  },
};

export function valueOf(name: string) {
  return flagsmith.getValue(name);
}

// A wrapper around a wrapper.
export const deep = (k: string) => Utils.isOn(k);
