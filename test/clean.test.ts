import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedState } from '../src/analyze/classify.js';
import { planClean } from '../src/clean/index.js';

const ON: ResolvedState = { enabled: true, value: null };
const OFF: ResolvedState = { enabled: false, value: null };
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Clean `flag` in a throwaway project; returns the new text of each changed file. */
function clean(files: Record<string, string>, flag: string, state: ResolvedState) {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  const result = planClean(root, flag, state);
  const after = Object.fromEntries(result.changes.map((c) => [c.file, c.after]));
  return { result, after };
}

const fixture = (file: string) => readFileSync(path.join('test/fixtures/clean-app/src', file), 'utf8');
const app = () => ({ 'src/flags.ts': fixture('flags.ts'), 'src/checkout.tsx': fixture('checkout.tsx'), 'src/server.ts': fixture('server.ts') });

describe('removing an enabled flag', () => {
  const { after, result } = clean(app(), 'new_checkout', ON);
  const checkout = after['src/checkout.tsx']!;

  it('keeps the new path, unwrapped, with its comment', () => {
    expect(checkout).toContain('export function Checkout({ cart }: { cart: Cart }) {\n  // Totals come from the new pricing service.\n  const total = cart.total();\n  return <NewCheckout total={total} />;\n}');
  });

  it('deletes the unreachable legacy path and the imports only it used', () => {
    expect(checkout).not.toContain('legacyTotal');
    expect(checkout).not.toContain("import { LegacyCheckout }");
    expect(checkout).not.toContain("import flagsmith from");
    expect(checkout).not.toContain('NEW_CHECKOUT');
    expect(result.changes[0]!.removed).toEqual(['import flagsmith', 'import NEW_CHECKOUT', 'import LegacyCheckout']);
  });

  it('leaves unrelated code exactly as it was', () => {
    expect(checkout).toContain("const { promo_strip, dark_mode } = useFlags(['promo_strip', 'dark_mode']);");
    expect(after['src/server.ts']).toBeUndefined();
  });
});

describe('removing a disabled flag', () => {
  const { after } = clean(app(), 'new_checkout', OFF);
  it('deletes the new path and keeps the legacy one', () => {
    const checkout = after['src/checkout.tsx']!;
    expect(checkout).not.toContain('NewCheckout');
    expect(checkout).toContain('  const legacyTotal = cart.legacyTotal();\n  return <LegacyCheckout total={legacyTotal} />;');
  });
});

describe('experiment flags', () => {
  it('follows the flag object through a variable and folds the comparison', () => {
    const { after } = clean(app(), 'checkout_button', { enabled: true, value: 'buy_now', variant: 'buy_now' });
    const checkout = after['src/checkout.tsx']!;
    expect(checkout).toContain("const label = 'Buy now';");
    expect(checkout).not.toContain('useExperiment');
  });

  it('control wins: the other branch survives', () => {
    const { after } = clean(app(), 'checkout_button', { enabled: true, value: 'control', variant: 'control' });
    expect(after['src/checkout.tsx']).toContain("const label = 'Checkout';");
  });

  it('removes exposure tracking calls', () => {
    const { after } = clean({
      'a.ts': "import flagsmith from '@flagsmith/flagsmith';\nexport function show() {\n  flagsmith.trackExposureEvent('banner', { value: 'x' });\n  render();\n}\n",
    }, 'banner', ON);
    expect(after['a.ts']).toBe('export function show() {\n  render();\n}\n');
  });
});

describe('useFlags', () => {
  it('drops the flag from the destructuring and the list, and inlines its uses', () => {
    const { after } = clean(app(), 'promo_strip', { enabled: true, value: 'Sale!' });
    const checkout = after['src/checkout.tsx']!;
    expect(checkout).toContain("const { dark_mode } = useFlags(['dark_mode']);");
    expect(checkout).toContain('<PromoStrip text="Sale!" />');
  });

  it('removes the JSX line and the component import when off', () => {
    const { after } = clean(app(), 'promo_strip', OFF);
    const checkout = after['src/checkout.tsx']!;
    expect(checkout).not.toContain('PromoStrip');
    expect(checkout).toContain("import { Logo } from './ui';");
  });

  it('re-indents JSX lifted out of a removed condition', () => {
    const { after } = clean({
      'a.tsx': [
        "import flagsmith from '@flagsmith/flagsmith';",
        'export const A = () => (',
        '  <div>',
        "    {flagsmith.hasFeature('x') && (",
        '      <Row>',
        '        <Cell />',
        '      </Row>',
        '    )}',
        '  </div>',
        ');',
        '',
      ].join('\n'),
    }, 'x', ON);
    expect(after['a.tsx']).toBe('export const A = () => (\n  <div>\n    <Row>\n      <Cell />\n    </Row>\n  </div>\n);\n');
  });

  it('removes the whole hook call when it was the only flag', () => {
    const { after } = clean({
      'a.tsx': "import { useFlags } from '@flagsmith/flagsmith/react';\nexport function A() {\n  const { only } = useFlags(['only']);\n  return only.enabled ? <B /> : null;\n}\n",
    }, 'only', ON);
    expect(after['a.tsx']).toBe('export function A() {\n  return <B />;\n}\n');
  });

  it('handles flags read through the returned object', () => {
    const { after } = clean({
      'a.tsx': "import { useFlags } from '@flagsmith/flagsmith/react';\nexport function A() {\n  const flags = useFlags(['x', 'y']);\n  return flags.x.enabled && flags.y.enabled;\n}\n",
    }, 'x', ON);
    expect(after['a.tsx']).toContain("const flags = useFlags(['y']);");
    expect(after['a.tsx']).toContain('return flags.y.enabled;');
  });
});

describe('server code', () => {
  it('inlines values through variables and removes the flag-name constant', () => {
    const { after } = clean(app(), 'max_items', { enabled: true, value: 25 });
    const server = after['src/server.ts']!;
    expect(server).toContain('return legacySearch(25);');
    expect(server).not.toContain('LIMIT_FLAG');
    expect(server).not.toMatch(/\n\n\n/);
  });

  it('negated checks pick the else branch', () => {
    const { after } = clean(app(), 'search_v2', ON);
    expect(after['src/server.ts']).toContain('  const limit = flags.getFeatureValue(LIMIT_FLAG);\n  return search(limit);\n}');
  });

  it("never touches a developer's own constant condition", () => {
    const { after } = clean(app(), 'search_v2', ON);
    expect(after['src/server.ts']).toContain("  if (true) {\n    console.log('debug');\n  }");
  });
});

describe('expression folding', () => {
  const run = (body: string, state: ResolvedState = ON) =>
    clean({ 'a.ts': `import flagsmith from '@flagsmith/flagsmith';\nexport function f(a: boolean, b: () => void) {\n${body}\n}\n` }, 'x', state).after['a.ts'];

  it('folds && and || in boolean contexts without dropping side effects', () => {
    expect(run("  if (a && flagsmith.hasFeature('x')) b();")).toContain('  if (a) b();');
    expect(run("  if (a || flagsmith.hasFeature('x')) b();", OFF)).toContain('  if (a) b();');
    expect(run("  if (a && flagsmith.hasFeature('x')) b();", OFF)).not.toContain('b()');
    // A call on the left might have side effects, so it isn't dropped.
    expect(run("  if (b() && flagsmith.hasFeature('x')) a;", OFF)).toContain('b() && false');
  });

  it('drops a constant from the middle of an && chain', () => {
    // Found on Flagsmith's own frontend: `a && b && !flag && (<X/>)`.
    expect(run("  return a && !flagsmith.hasFeature('x') && b();", OFF)).toContain('  return a && b();');
    expect(run("  return a || flagsmith.hasFeature('x') || b();", OFF)).toContain('  return a || b();');
    // Not an identity: `a && false && b()` must not become `a && b()`.
    expect(run("  return a && flagsmith.hasFeature('x') && b();", OFF)).toContain('a && false && b()');
  });

  it('inlines a const holding the flag into every use', () => {
    const out = run("  const on = flagsmith.hasFeature('x');\n  if (on) b();\n  return on ? 1 : 2;");
    expect(out).toContain('  b();\n  return 1;');
    expect(out).not.toContain('const on');
  });

  it('folds an else-if chain', () => {
    const out = run("  if (flagsmith.hasFeature('x')) {\n    b();\n  } else if (a) {\n    a;\n  }", OFF);
    expect(out).toContain('export function f(a: boolean, b: () => void) {\n  if (a) {\n    a;\n  }\n}');
  });

  it('keeps braces when unwrapping would collide with a name used later', () => {
    const out = run("  const total = 1;\n  if (flagsmith.hasFeature('x')) {\n    const total = 2;\n    b();\n  }\n  return total;");
    expect(out).toContain('  {\n    const total = 2;\n    b();\n  }\n  return total;');
  });

  it('keeps statements after a return when a function declaration is hoisted from there', () => {
    const out = run("  if (flagsmith.hasFeature('x')) {\n    return helper();\n  }\n  legacy();\n  function helper() { return 1; }");
    expect(out).toContain('function helper()');
    expect(out).toContain('legacy();');
  });
});

describe('what the codemod refuses', () => {
  it('a flag object used as a whole', () => {
    const { result } = clean({
      'a.tsx': "import { useExperiment } from '@flagsmith/flagsmith/react';\nexport function A() {\n  const exp = useExperiment('x');\n  return <B exp={exp} />;\n}\n",
    }, 'x', ON);
    expect(result.changes).toEqual([]);
    expect(result.refusals[0]!.reason).toMatch(/used as a whole/);
  });

  it('a name that could be several flags', () => {
    const { result } = clean({
      'a.ts': "import flagsmith from '@flagsmith/flagsmith';\nexport const v = (c: boolean) => flagsmith.hasFeature(c ? 'x' : 'y');\n",
    }, 'x', ON);
    expect(result.refusals[0]!.reason).toMatch(/could be any of x, y/);
  });

});

describe('a repository with both languages', () => {
  it('rewrites the TypeScript and the Python reads in one plan', () => {
    const { after, result } = clean({
      'web/a.ts': "import flagsmith from '@flagsmith/flagsmith';\nexport const on = () => (flagsmith.hasFeature('x') ? 'new' : 'old');\n",
      'api/views.py': 'from flagsmith import Flagsmith\n\n\ndef view(flags):\n    return "new" if flags.is_feature_enabled("x") else "old"\n',
    }, 'x', ON);
    expect(after['web/a.ts']).toBe("export const on = () => 'new';\n");
    expect(after['api/views.py']).toContain('    return "new"\n');
    expect(result.refusals).toEqual([]);
  });
});

describe('grouping parentheses', () => {
  const run = (body: string) =>
    clean({ 'a.ts': `import flagsmith from '@flagsmith/flagsmith';\n${body}\n` }, 'x', ON).after['a.ts'];

  it('go around a simple value', () => {
    expect(run("export const a = 'v-' + (flagsmith.hasFeature('x') ? 'new' : 'old');")).toBe("export const a = 'v-' + 'new';\n");
  });

  it('stay around an object literal returned from an arrow function', () => {
    expect(run("export const a = () => (flagsmith.hasFeature('x') ? ({ k: 1 }) : ({ k: 2 }));")).toBe('export const a = () => ({ k: 1 });\n');
  });

  it('stay around a number that a property is read from', () => {
    expect(run("export const a = (flagsmith.hasFeature('x') ? 1 : 2).toFixed(1);")).toBe('export const a = (1).toFixed(1);\n');
  });
});
