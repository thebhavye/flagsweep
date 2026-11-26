import { describe, expect, it } from 'vitest';
import { scan } from '../src/scan/index.js';

const summary = (root: string) => {
  const result = scan(root);
  return {
    refs: result.references.map((r) => `${r.file}:${r.line} ${r.method} ${r.flag} ${r.resolution}`),
    dynamic: result.dynamic.map((d) => `${d.file}:${d.line} ${d.method}(${d.expression})`),
    errors: result.errors.map((e) => e.file),
  };
};

describe('JavaScript and TypeScript scanner', () => {
  const { refs, dynamic, errors } = summary('test/fixtures/js-app');

  it('resolves inline strings', () => {
    expect(refs).toContain('src/server.js:9 isFeatureEnabled search_v2 literal');
    expect(refs).toContain('src/checkout.tsx:7 useExperiment checkout_button literal');
  });

  it('resolves constants, enums and as-const objects imported from another file', () => {
    expect(refs).toContain('src/checkout.tsx:8 hasFeature new_checkout constant');
    expect(refs).toContain('src/checkout.tsx:11 hasFeature dark_mode constant');
    expect(refs).toContain('src/checkout.tsx:9 getValue banner_color constant');
    expect(refs).toContain('src/server.js:8 getFeatureValue max_items constant');
  });

  it('resolves computed template literals', () => {
    expect(refs).toContain('src/server.js:10 getFlag legacy_banner constant');
  });

  it('expands useFlags lists, including spread readonly tuples', () => {
    expect(refs).toContain('src/checkout.tsx:6 useFlags promo_strip constant');
    expect(refs).toContain('src/checkout.tsx:6 useFlags footer_links constant');
    expect(refs).toContain('src/checkout.tsx:6 useFlags legacy_banner literal');
  });

  it('reports both sides of a conditional name as a union', () => {
    expect(refs).toContain('src/checkout.tsx:12 hasFeature beta_a union');
    expect(refs).toContain('src/checkout.tsx:12 hasFeature beta_b union');
  });

  it('reads property access on getAllFlags()', () => {
    expect(refs).toContain('src/checkout.tsx:13 getAllFlags legacy_banner literal');
  });

  it('ignores generic method names on unrelated objects', () => {
    expect(refs.join('\n')).not.toMatch(/not_a_flag/);
  });

  it('accepts a generic method when the receiver is named like a flag source', () => {
    expect(refs).toContain('src/unrelated.ts:7 getValue via_receiver literal');
  });

  it('reports reads it cannot resolve instead of dropping them', () => {
    expect(dynamic).toEqual(['src/checkout.tsx:18 hasFeature(`beta_${name}`)']);
    expect(errors).toEqual([]);
  });
});

describe('wrapper detection', () => {
  const result = scan('test/fixtures/js-app');
  const refs = result.references.map((r) => `${r.file}:${r.line} ${r.method} ${r.flag}`);

  it('finds wrapper functions and methods automatically', () => {
    expect(result.wrappers.map((w) => `${w.name}(${w.argIndex}) wraps ${w.wraps} → ${w.read}`).sort()).toEqual([
      'deep(0) wraps isOn → enabled',
      'isOn(0) wraps hasFeature → enabled',
      'valueOf(0) wraps getValue → value',
    ]);
  });

  it('counts calls to wrappers, including a wrapper of a wrapper', () => {
    expect(refs).toContain('src/uses-wrappers.ts:3 isOn wrapped_flag');
    expect(refs).toContain('src/uses-wrappers.ts:4 valueOf wrapped_value');
    expect(refs).toContain('src/uses-wrappers.ts:5 deep deep_flag');
  });

  it('matches by declaration, so a same-named method elsewhere is not a read', () => {
    expect(refs.join('\n')).not.toMatch(/not_a_flag_either/);
  });

  it("doesn't report a wrapper's own forwarding read as dynamic", () => {
    expect(result.dynamic.map((d) => d.file)).not.toContain('src/wrappers.ts');
  });
});

describe('Python scanner', () => {
  const { refs, dynamic, errors } = summary('test/fixtures/py-app');

  it('resolves constants imported with a relative import', () => {
    expect(refs).toContain('app/views.py:11 is_feature_enabled new_checkout constant');
    expect(refs).toContain('app/views.py:13 get_feature_value max_items constant');
  });

  it('resolves constants read through an imported module', () => {
    expect(refs).toContain('app/module_constants.py:8 is_feature_enabled new_checkout constant');
    expect(refs).toContain('app/module_constants.py:8 get_feature_value new_checkout constant');
  });

  it('resolves str Enum members with and without .value', () => {
    expect(refs).toContain('app/views.py:14 is_feature_enabled dark_mode constant');
    expect(refs).toContain('app/views.py:15 is_feature_enabled search_v2 constant');
  });

  it('handles conditional names, experiment flags and keyword arguments', () => {
    expect(refs).toContain('app/views.py:16 is_feature_enabled beta_a union');
    expect(refs).toContain('app/views.py:17 get_experiment_flag checkout_button literal');
    expect(refs).toContain('app/views.py:26 get_flag legacy_banner literal');
  });

  it('ignores get_flag in files that do not use Flagsmith', () => {
    expect(refs.join('\n')).not.toMatch(/not_a_flag/);
  });

  it('finds wrapper functions and methods, including a wrapper of a wrapper', () => {
    const result = scan('test/fixtures/py-app');
    expect(result.wrappers.map((w) => `${w.name}(${w.argIndex}) wraps ${w.wraps}`).sort()).toEqual([
      'beta_on(1) wraps flag_on',
      'feature_value(0) wraps get_feature_value',
      'flag_on(0) wraps is_feature_enabled',
    ]);
    expect(refs).toContain('app/uses_helpers.py:6 flag_on helper_flag literal');
    expect(refs).toContain('app/uses_helpers.py:7 flag_on module_attr_flag literal');
    expect(refs).toContain('app/uses_helpers.py:8 feature_value method_value_flag literal');
    expect(refs).toContain('app/uses_helpers.py:9 beta_on deep_helper_flag literal');
    // flag_on_elsewhere is a different function, defined elsewhere: not a read.
    expect(refs.join('\n')).not.toMatch(/not_a_flag/);
  });

  it('reports dynamic reads and unparseable files', () => {
    expect(dynamic).toEqual(["app/views.py:22 is_feature_enabled(f'beta_{name}')"]);
    expect(errors).toEqual(['app/broken.py']);
  });
});

describe('which files are scanned', () => {
  it('scans a folder its git repository ignores, instead of finding nothing', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const repo = mkdtempSync(path.join(tmpdir(), 'flagsweep-ignored-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      writeFileSync(path.join(repo, '.gitignore'), 'workspace/\n');
      mkdirSync(path.join(repo, 'workspace'));
      writeFileSync(path.join(repo, 'workspace', 'app.ts'), "import flagsmith from 'flagsmith';\nflagsmith.hasFeature('new_checkout');\n");
      writeFileSync(path.join(repo, 'tracked.ts'), "import flagsmith from 'flagsmith';\nflagsmith.hasFeature('search_v2');\n");
      expect(scan(path.join(repo, 'workspace')).references.map((r) => r.flag)).toEqual(['new_checkout']);
      // From the repository root, the ignored folder stays out.
      expect(scan(repo).references.map((r) => r.flag)).toEqual(['search_v2']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
