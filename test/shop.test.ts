// The Track 1 shop: Flagsweep finds the read that leaves the cart page out of
// the experiment, and the simulator's ground truth is what the README states.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scan } from '../src/scan/index.js';
// @ts-expect-error plain ES module without types
import { CLICK_RATE, SHARE_RETURNING, truth } from '../examples/shop/experiment/shoppers.mjs';

const SHOP = path.resolve(fileURLToPath(new URL('../examples/shop', import.meta.url)));

describe('the Track 1 shop', () => {
  it('reads buy_button with an exposure on every page, now that the cart page is fixed', () => {
    const reads = scan(SHOP).references.filter((r) => r.flag === 'buy_button').map((r) => `${r.file}:${r.line} ${r.method}`).sort();
    expect(reads).toEqual(['pages/cart.mjs:7 getExperimentFlag', 'pages/product.mjs:6 getExperimentFlag']);
  });

  it('keeps the cart page as it was, without an exposure, for the comparison run, outside what Flagsweep scans', () => {
    const before = readFileSync(path.join(SHOP, 'experiment', 'before', 'cart.mjs.txt'), 'utf8');
    expect(before).toContain("flags.getFeatureValue('buy_button')");
    expect(scan(SHOP).references.some((r) => r.file.includes('before'))).toBe(false);
  });

  it('has a ground truth where "Buy now" helps new shoppers, hurts returning ones, and loses overall', () => {
    expect(SHARE_RETURNING).toBe(0.4);
    expect(CLICK_RATE.new.buy_now).toBeGreaterThan(CLICK_RATE.new.checkout);
    expect(CLICK_RATE.returning.buy_now).toBeLessThan(CLICK_RATE.returning.checkout);
    const t = truth();
    expect(t.click.checkout).toBeCloseTo(0.36);
    expect(t.click.buy_now).toBeCloseTo(0.354);
    expect(t.lift).toBeLessThan(0);
  });
});
