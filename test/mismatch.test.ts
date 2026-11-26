import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { equals, findMismatches, openFeatureOutcome, servedValues, variantKeys, type Served } from '../src/analyze/mismatch.js';
import { scan } from '../src/scan/index.js';
import type { OpenFeatureRuntime, ValueType } from '../src/scan/types.js';
import { SnapshotBuilder, option, ref, scanOf } from './helpers.js';

const compared = (root: string) =>
  scan(root).references.map((r) => `${r.line} ${r.flag} ${JSON.stringify((r.compared ?? []).map((c) => [c.line, c.value, c.semantics, ...(c.subject ? [c.subject] : [])]))}`);

describe('recording what code compares a flag value with', () => {
  it('JavaScript: direct, through const, enum and as-const constants, flag objects, destructuring, switch and includes', () => {
    expect(compared('test/fixtures/usage-js')).toEqual([
      '9 plan [[9,"pro","strict"]]',
      '10 max_items [[10,"25","loose"]]',
      '15 plan [[16,"pro","strict"]]',
      '17 max_items [[17,25,"strict"]]',
      '21 checkout_button [[22,"buy-now","strict"],[23,"control","strict","variant"]]',
      '24 theme [[26,"dark","strict"],[28,"light","strict"]]',
      '31 region [[31,"eu","strict"],[31,"us","strict"]]',
      // a variable on the other side, and a reassigned let: not certain, not recorded
      '35 plan []',
      '38 plan []',
    ]);
  });

  it('Python: ==, in, match (with a class constant), is None, flag objects, and names assigned once', () => {
    expect(compared('test/fixtures/usage-py')).toEqual([
      '12 discount_rate []',
      '13 shipping_tier [[14,"Express","python"]]',
      '16 max_items [[16,25,"python"],[16,50,"python"]]',
      '18 plan [[19,"pro","python"],[19,"team","python"],[21,null,"identity"]]',
      '27 plan []',
      '30 plan []',
      '34 checkout_button [[35,"buy-now","python"],[37,"buy_now","python","variant"]]',
      '39 max_items [[39,null,"identity"]]',
    ]);
  });

  it('Python: records the type an OpenFeature read asks for, and its literal default', () => {
    const refs = scan('test/fixtures/usage-py').references;
    const rate = refs.find((r) => r.flag === 'discount_rate')!;
    expect([rate.expects, rate.fallback]).toEqual(['float', 0]);
    const tier = refs.find((r) => r.flag === 'shipping_tier')!;
    expect([tier.expects, tier.fallback]).toEqual(['string', 'standard']);
    expect(refs.find((r) => r.flag === 'checkout_button')!.expects).toBeUndefined();
  });
});

describe("what Flagsmith's OpenFeature provider returns", () => {
  const on = (value: Served['value']) => ({ enabled: true, value });

  it('can never return a Flagsmith value for a float read: Flagsmith stores decimals as strings', () => {
    expect(openFeatureOutcome('float', on('0.15'))).toBeUndefined();
    expect(openFeatureOutcome('float', on(1))).toBeUndefined(); // isinstance(1, float) is False
  });

  it('needs the exact type otherwise, with a boolean counting as an integer like isinstance', () => {
    expect(openFeatureOutcome('integer', on(25))).toEqual({ value: 25 });
    expect(openFeatureOutcome('integer', on('25'))).toBeUndefined();
    expect(openFeatureOutcome('integer', on(true))).toEqual({ value: true });
    expect(openFeatureOutcome('string', on(25))).toBeUndefined();
    expect(openFeatureOutcome('string', on(null))).toBeUndefined();
    expect(openFeatureOutcome('string', { enabled: false, value: 'x' })).toBeUndefined();
  });

  it('parses objects from a JSON string', () => {
    expect(openFeatureOutcome('object', on('{"a": 1}'))).toEqual({ value: { a: 1 } });
    expect(openFeatureOutcome('object', on('not json'))).toBeUndefined();
    expect(openFeatureOutcome('object', on('5'))).toBeUndefined();
  });
});

describe('equality follows each language', () => {
  it('JavaScript === and ==', () => {
    expect(equals(25, '25', 'strict')).toBe(false);
    expect(equals(25, '25', 'loose')).toBe(true);
    expect(equals(true, 1, 'loose')).toBe(true);
    expect(equals(null, 0, 'loose')).toBe(false);
  });

  it('Python == and is', () => {
    expect(equals(25, '25', 'python')).toBe(false);
    expect(equals(true, 1, 'python')).toBe(true);
    expect(equals(true, 1, 'identity')).toBe(false);
    expect(equals(null, null, 'identity')).toBe(true);
  });
});

describe('finding mismatches', () => {
  const served = (...values: [string, Served['value'], boolean?][]): Served[] =>
    values.map(([environment, value, enabled = true]) => ({ environment, source: 'environment default', enabled, value }));

  it('reports a float read that always gets its default, with how to fix it', () => {
    const [m] = findMismatches(
      [ref('discount_rate', { language: 'python', method: 'get_float_value', read: 'value_or_default', expects: 'float', fallback: 0 })],
      served(['Development', '0.15'], ['Production', '0.15']),
      { complete: true },
    );
    expect(m!.kind).toBe('type');
    expect(m!.message).toBe('get_float_value() asks for a float, but Flagsmith serves the string "0.15". Every call returns the default 0.0 instead, without an error.');
    expect(m!.hint).toMatch(/no float type/);
  });

  it('names the environments when only some fall back, and ignores disabled ones', () => {
    const [m] = findMismatches(
      [ref('max_items', { language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', fallback: 10 })],
      served(['Development', 25], ['Production', '25'], ['Staging', 'x', false]),
      { complete: true },
    );
    expect(m!.message).toMatch(/In Production, every call returns the default 10/);
    expect(m!.hint).toMatch(/looks like a number but is stored as a string/);
  });

  it('reports a comparison no served value can satisfy, with a case hint', () => {
    const [m] = findMismatches(
      [ref('shipping_tier', { read: 'value', compared: [{ value: 'Express', semantics: 'python', line: 14 }] })],
      served(['Development', 'express'], ['Production', 'standard']),
      { complete: true },
    );
    expect(m).toMatchObject({ kind: 'comparison', line: 14 });
    expect(m!.message).toBe('Compares the value with "Express", which Flagsmith never serves: it serves "express", "standard". The branch for "Express" can\'t run.');
    expect(m!.hint).toBe('Flagsmith serves "express": the case differs.');
  });

  it('explains a string compared with the number Flagsmith serves', () => {
    const [m] = findMismatches(
      [ref('max_items', { read: 'value', compared: [{ value: '25', semantics: 'strict', line: 3 }] })],
      served(['Production', 25]),
      { complete: true },
    );
    expect(m!.hint).toBe('Flagsmith serves the number 25, not the string "25".');
    // The same comparison with JavaScript's == matches.
    expect(findMismatches([ref('max_items', { read: 'value', compared: [{ value: '25', semantics: 'loose', line: 3 }] })], served(['Production', 25]), { complete: true })).toEqual([]);
  });

  it('counts an OpenFeature default as a possible value', () => {
    const read = ref('tier', { language: 'python', read: 'value_or_default', expects: 'string', fallback: 'standard', compared: [{ value: 'standard', semantics: 'python', line: 2 }] });
    expect(findMismatches([read], served(['Production', 'express', false]), { complete: true })).toEqual([]);
    // A default that isn't a literal: the possible values aren't known, so nothing is claimed.
    const unknown = { ...read, fallback: undefined, compared: [{ value: 'nope', semantics: 'python' as const, line: 2 }] };
    expect(findMismatches([unknown], served(['Production', 'express', false]), { complete: true })).toEqual([]);
  });

  it("doesn't check comparisons when some values can't be seen (Edge identities)", () => {
    const read = ref('tier', { read: 'value', compared: [{ value: 'gold', semantics: 'strict', line: 2 }] });
    expect(findMismatches([read], served(['Production', 'silver']), { complete: false })).toEqual([]);
  });

  it('includes multivariate variants, segment and identity overrides as served values', () => {
    const b = new SnapshotBuilder();
    const buyNow = option('buy_now', 'buy_now');
    const f = b.feature('checkout_button', { type: 'MULTIVARIATE', multivariate_options: [buyNow] });
    b.everywhere(f, { value: 'checkout', multivariate_feature_state_values: [{ multivariate_feature_option: buyNow.id, percentage_allocation: 50 }] });
    b.state(f, 2, { feature_segment: 77, value: 'segment_copy' });
    b.state(f, 2, { identity: 88, value: 'vip_copy' });
    const values = servedValues(f, b.environments, b.states).map((s) => `${s.environment} ${s.source} ${s.value}`);
    expect(values).toEqual([
      'Development environment default checkout',
      'Development variant "buy_now" buy_now',
      'Production environment default checkout',
      'Production variant "buy_now" buy_now',
      'Production segment override segment_copy',
      'Production identity override vip_copy',
    ]);
    const check = (value: string) => findMismatches([ref('checkout_button', { read: 'flag', compared: [{ value, semantics: 'strict', line: 1 }] })], servedValues(f, b.environments, b.states), { complete: true });
    expect(check('buy_now')).toEqual([]);
    expect(check('vip_copy')).toEqual([]);
    expect(check('buy-now')[0]!.hint).toBe('Did you mean "buy_now"?');
  });
});

describe("comparisons on an experiment flag's .variant", () => {
  const read = (value: string) => ref('checkout_button', { read: 'flag', compared: [{ value, semantics: 'strict', line: 5, subject: 'variant' }] });
  const served: Served[] = [{ environment: 'Production', source: 'environment default', enabled: true, value: 'checkout' }];

  it(`checks against the variant keys and the SDK's "control", not the values`, () => {
    const b = new SnapshotBuilder();
    const f = b.feature('checkout_button', { type: 'MULTIVARIATE', multivariate_options: [option('buy_now', 'Buy now')] });
    const keys = variantKeys(f);
    expect(keys).toEqual(['control', null, 'buy_now']);
    expect(findMismatches([read('control')], served, { complete: true, variantKeys: keys })).toEqual([]);
    expect(findMismatches([read('buy_now')], served, { complete: true, variantKeys: keys })).toEqual([]);
    const [m] = findMismatches([read('Buy now')], served, { complete: true, variantKeys: keys });
    expect(m!.message).toBe(`Compares the variant with "Buy now", but the flag's variants are "control", "buy_now". The branch for "Buy now" can't run.`);
  });

  it('reports a variant check on a flag with no variants', () => {
    const b = new SnapshotBuilder();
    const [m] = findMismatches([read('control')], served, { complete: true, variantKeys: variantKeys(b.feature('plain')) });
    expect(m!.message).toMatch(/has no variants, so .variant is never set/);
  });
});

describe('mismatches in the audit', () => {
  it('make the flag an error and block clean, without changing its status', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_rate');
    b.everywhere(f, { value: '0.15' });
    const audit = classify(
      scanOf([ref('discount_rate', { language: 'python', method: 'get_float_value', read: 'value_or_default', expects: 'float', fallback: 0 })]),
      b.build(),
    );
    const report = audit.flags.find((x) => x.flag === 'discount_rate')!;
    expect(report.status).toBe('stale');
    expect(report.severity).toBe('error');
    expect(report.mismatches).toHaveLength(1);
    expect(report.blockers.at(-1)).toMatch(/disagree about this flag's value/);
    expect(audit.mismatched).toBe(1);
  });

  it('leave a flag the code and Flagsmith agree on alone', () => {
    const b = new SnapshotBuilder();
    const f = b.feature('tier');
    b.everywhere(f, { value: 'express' });
    const audit = classify(scanOf([ref('tier', { read: 'value', compared: [{ value: 'express', semantics: 'strict', line: 1 }] })]), b.build());
    expect(audit.flags[0]!.mismatches).toEqual([]);
    expect(audit.mismatched).toBe(0);
  });
});

describe('the provider model matches the real SDKs', () => {
  // Measured on self-hosted Flagsmith: one flag set to each value in turn and
  // read through every official OpenFeature provider (see the fixture).
  const matrix = JSON.parse(readFileSync('test/fixtures/flagsmith/sdk-matrix.json', 'utf8')) as Record<string, string | { value: unknown; error: string | null }>[];
  const readers: [string, OpenFeatureRuntime, ValueType, unknown][] = [
    ['node getNumberValue', 'node', 'number', 0],
    ['node getStringValue', 'node', 'string', 'default'],
    ['web getNumberValue', 'web', 'number', 0],
    ['web getStringValue', 'web', 'string', 'default'],
    ['python get_integer_value', 'python', 'integer', 0],
    ['python get_float_value', 'python', 'float', 0],
    ['python get_string_value', 'python', 'string', 'default'],
  ];
  for (const row of matrix) {
    const label = row.flagsmith as string;
    const [state, ...rest] = label.split(' ');
    const served = { enabled: state === 'on', value: JSON.parse(rest.join(' ')) as Served['value'] };
    for (const [column, runtime, type, fallback] of readers) {
      it(`${column} of ${label}`, () => {
        const measured = row[column] as { value: unknown; error: string | null };
        const outcome = openFeatureOutcome(type, served, runtime);
        expect(outcome === undefined ? fallback : outcome.value).toEqual(measured.value);
        expect(outcome === undefined).toBe(measured.error !== null);
      });
    }
  }
});
