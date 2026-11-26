import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedState } from '../src/analyze/classify.js';
import { planClean } from '../src/clean/index.js';

const ON: ResolvedState = { enabled: true, value: null };
const OFF: ResolvedState = { enabled: false, value: null };
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function clean(files: Record<string, string>, flag: string, state: ResolvedState) {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-py-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  const result = planClean(root, flag, state);
  return { result, after: Object.fromEntries(result.changes.map((c) => [c.file, c.after])) };
}

const shop = () => Object.fromEntries(['__init__.py', 'flags.py', 'views.py'].map((f) => [
  `shop/${f}`, readFileSync(path.join('test/fixtures/py-clean/shop', f), 'utf8'),
]));

/** A one-function module that imports the SDK, so its reads count. */
const fn = (body: string) => ({ 'app.py': `from flagsmith import Flagsmith\n\n\ndef f(flags, a, b, items):\n${body}\n` });

describe('Django-style views', () => {
  it('lifts the surviving branch, deletes the unreachable legacy path and its imports', () => {
    const { after, result } = clean(shop(), 'new_checkout', ON);
    const views = after['shop/views.py']!;
    expect(views).toContain([
      'def checkout(request):',
      '    flags = flagsmith.get_identity_flags(request.user.id)',
      '    # Totals come from the new pricing service.',
      '    total = new_total(request.cart)',
      '    return render(request, "checkout/new.html", {"total": total})',
      '',
      '',
      'def listing(request):',
    ].join('\n'));
    expect(views).toContain('from .flags import Flags\n');
    expect(views).toContain('from .legacy import legacy_search\n');
    expect(result.changes[0]!.removed).toEqual(['import NEW_CHECKOUT', 'import legacy_checkout']);
  });

  it('edits correctly after non-ASCII text on the same line', () => {
    const { after } = clean(shop(), 'new_checkout', ON);
    expect(after['shop/views.py']).toContain('    title = "Café — " + "new"\n');
  });

  it('keeps the old path when the flag is off', () => {
    const { after } = clean(shop(), 'new_checkout', OFF);
    const views = after['shop/views.py']!;
    expect(views).toContain('    flags = flagsmith.get_identity_flags(request.user.id)\n    total = legacy_checkout(request.cart)\n');
    expect(views).not.toContain('new_total');
  });

  it('turns the elif into an if when the first branch goes', () => {
    const { after } = clean(shop(), 'search_v2', ON);
    expect(after['shop/views.py']).toContain([
      '    items = request.catalog[:limit]',
      '    if request.user.is_staff:',
      '        results = staff_search(items)',
      '    else:',
      '        results = search(items)',
    ].join('\n'));
  });

  it('inlines a value through a variable and removes the flag-name constant', () => {
    const { after, result } = clean(shop(), 'max_items', { enabled: true, value: 25 });
    expect(after['shop/views.py']).toContain('    items = request.catalog[:25]\n');
    expect(after['shop/views.py']).not.toContain('LIMIT_FLAG');
    expect(result.changes[0]!.removed).toEqual(['constant LIMIT_FLAG']);
  });

  it('follows a flag object through .value and .enabled', () => {
    const { after } = clean(shop(), 'promo_strip', { enabled: true, value: 'Sale!' });
    const views = after['shop/views.py']!;
    expect(views).toContain('    text = "Sale!"\n');
    // `x and True` is x only when x is a real bool, which isn't known: kept.
    expect(views).toContain('    show = request.user.is_authenticated and True\n');
    expect(views).not.toMatch(/Flags/); // the enum import went with its last use
  });

  it('ships an experiment winner and removes the exposure tracking', () => {
    const { after } = clean(shop(), 'checkout_button', { enabled: true, value: 'buy_now', variant: 'buy_now' });
    expect(after['shop/views.py']).toContain('def experiment(request):\n    label = "Buy now"\n    return label\n');
  });

  it("never touches a developer's own constant condition", () => {
    for (const flag of ['new_checkout', 'search_v2', 'checkout_button']) {
      expect(clean(shop(), flag, ON).after['shop/views.py']).toContain('    if True:\n        print("a developer\'s own constant condition")\n');
    }
  });
});

describe('Python semantics', () => {
  it('puts pass in a block the rewrite empties', () => {
    const { after } = clean(fn('    for x in items:\n        if flags.is_feature_enabled("x"):\n            a(x)'), 'x', OFF);
    expect(after['app.py']).toContain('    for x in items:\n        pass\n');
  });

  it('never re-indents the inside of a multi-line string', () => {
    const { after } = clean(fn('    if flags.is_feature_enabled("x"):\n        sql = """\n            SELECT 1\n        """\n        return sql\n    return None'), 'x', ON);
    expect(after['app.py']).toContain('    sql = """\n            SELECT 1\n        """\n    return sql\n');
  });

  it('handles one-line suites without dragging the header along', () => {
    const { after } = clean(fn('    if flags.is_feature_enabled("x"): return a\n    else: return b'), 'x', OFF);
    expect(after['app.py']).toContain('def f(flags, a, b, items):\n    return b\n');
  });

  it('folds and/or keeping value semantics', () => {
    expect(clean(fn('    return a and flags.is_feature_enabled("x") and b()'), 'x', ON).after['app.py']).toContain('    return a and b()\n');
    expect(clean(fn('    return a and flags.is_feature_enabled("x") and b()'), 'x', OFF).after['app.py']).toContain('    return a and False\n');
    expect(clean(fn('    return a or flags.is_feature_enabled("x") or b()'), 'x', OFF).after['app.py']).toContain('    return a or b()\n');
    expect(clean(fn('    if a and flags.is_feature_enabled("x"):\n        b()'), 'x', ON).after['app.py']).toContain('    if a:\n        b()\n');
  });

  it("doesn't inline a variable that is reassigned", () => {
    const { after } = clean(fn('    on = flags.is_feature_enabled("x")\n    if a:\n        on = False\n    return on'), 'x', ON);
    expect(after['app.py']).toContain('    on = True\n    if a:\n        on = False\n    return on\n');
  });

  it('keeps imports in __init__.py, which re-exports them', () => {
    const { result } = clean({
      'pkg/__init__.py': 'from flagsmith import Flagsmith\nfrom .names import X\n\nON = Flagsmith().get_environment_flags().is_feature_enabled("x")\n',
      'pkg/names.py': 'X = 1\n',
    }, 'x', ON);
    expect(result.changes[0]!.after).toContain('from .names import X\n');
  });

  it("keeps a flag-name constant another module imports", () => {
    const { after } = clean({
      'pkg/__init__.py': '',
      'pkg/views.py': 'from flagsmith import Flagsmith\n\nNAME = "x"\n\n\ndef f(flags):\n    return flags.is_feature_enabled(NAME)\n',
      'pkg/other.py': 'from .views import NAME\n\nprint(NAME)\n',
    }, 'x', ON);
    expect(after['pkg/views.py']).toContain('NAME = "x"');
  });

  it('removes a value constant only the dead branch used, unless another module reads it as an attribute', () => {
    const files = {
      'pkg/__init__.py': '',
      'pkg/pricing.py': 'from flagsmith import Flagsmith\n\nSHIPPING = 4.99\n\n\ndef f(flags):\n    if flags.is_feature_enabled("free_shipping"):\n        return 0.0\n    return SHIPPING\n',
    };
    const { after, result } = clean(files, 'free_shipping', ON);
    expect(after['pkg/pricing.py']).toBe('from flagsmith import Flagsmith\n\n\ndef f(flags):\n    return 0.0\n');
    expect(result.changes[0]!.removed).toEqual(['constant SHIPPING']);

    const read = clean({ ...files, 'pkg/report.py': 'from pkg import pricing\n\nprint(pricing.SHIPPING)\n' }, 'free_shipping', ON);
    expect(read.after['pkg/pricing.py']).toContain('SHIPPING = 4.99');
  });

  it('rewrites calls to wrapper functions', () => {
    const { after } = clean({
      'app/__init__.py': '',
      'app/helpers.py': 'from flagsmith import Flagsmith\n\n\ndef flag_on(name, user):\n    return Flagsmith().get_identity_flags(user).is_feature_enabled(name)\n',
      'app/views.py': 'from .helpers import flag_on\n\n\ndef page(user):\n    if flag_on("x", user):\n        return "new"\n    return "old"\n',
    }, 'x', ON);
    // The import's only use is gone, so it goes too, and no blank lines lead the file.
    expect(after['app/views.py']).toBe('def page(user):\n    return "new"\n');
  });

  it('keeps Windows line endings', () => {
    const { after } = clean({ 'app.py': 'from flagsmith import Flagsmith\r\n\r\n\r\ndef f(flags):\r\n    if flags.is_feature_enabled("x"):\r\n        return 1\r\n    return 2\r\n' }, 'x', ON);
    // The SDK import was unused before the rewrite too, so it stays: not ours to remove.
    expect(after['app.py']).toBe('from flagsmith import Flagsmith\r\n\r\n\r\ndef f(flags):\r\n    return 1\r\n');
  });

  it('regenerates a multi-line import with the file\'s own line endings', () => {
    // Found on Flagsmith's backend, checked out with CRLF on Windows.
    const { after } = clean({
      'pkg/__init__.py': '',
      'pkg/names.py': 'A = "x"\r\nB = 2\r\nC = 3\r\n',
      'pkg/views.py': 'from flagsmith import Flagsmith\r\nfrom .names import (\r\n    A,\r\n    B,\r\n    C,\r\n)\r\n\r\n\r\ndef f(flags):\r\n    return flags.is_feature_enabled(A), B, C\r\n',
    }, 'x', ON);
    expect(after['pkg/views.py']).toContain('from .names import (\r\n    B,\r\n    C,\r\n)\r\n');
    expect(after['pkg/views.py']!.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('refuses a name that could be several flags', () => {
    const { result } = clean(fn('    return flags.is_feature_enabled("x" if a else "y")'), 'x', ON);
    expect(result.changes).toEqual([]);
    expect(result.refusals[0]!.reason).toMatch(/could be any of x, y/);
  });

  it('refuses a flag object used as a whole', () => {
    const { result } = clean(fn('    flag = flags.get_flag("x")\n    return render(flag)'), 'x', ON);
    expect(result.changes).toEqual([]);
    expect(result.refusals[0]!.reason).toMatch(/used as a whole/);
  });
});

describe('OpenFeature with the Flagsmith provider', () => {
  // How Flagsmith's own backend reads flags (integrations/flagsmith/client.py).
  const of = (body: string) => ({
    'app.py': `from openfeature import api\n\nclient = api.get_client()\n\n\ndef f(settings):\n${body}\n`,
  });
  const run = (body: string, state: ResolvedState) => clean(of(body), 'x', state).after['app.py'];

  it('get_boolean_value reads whether the flag is enabled', () => {
    expect(run('    if client.get_boolean_value("x", False):\n        return "new"\n    return "old"', ON)).toContain('def f(settings):\n    return "new"\n');
    expect(run('    if client.get_boolean_value("x", True):\n        return "new"\n    return "old"', OFF)).toContain('def f(settings):\n    return "old"\n');
  });

  it('typed reads give the value when the flag is enabled', () => {
    expect(run('    return client.get_string_value("x", "fallback")', { enabled: true, value: 'clickhouse' })).toContain('    return "clickhouse"\n'); // in the file's quote style
    expect(run('    return client.get_integer_value("x", 10)', { enabled: true, value: 25 })).toContain('    return 25\n');
  });

  it("typed reads give the caller's default when the flag is disabled", () => {
    expect(run('    return client.get_string_value("x", "fallback")', { enabled: false, value: 'clickhouse' })).toContain('    return "fallback"\n');
  });

  it('a value of the wrong type falls back to the default, exactly as the provider does', () => {
    // An int flag read as a float: isinstance(25, float) is False, so the default.
    expect(run('    return client.get_float_value("x", 1.5)', { enabled: true, value: 25 })).toContain('    return 1.5\n');
    // A bool is an int in Python, and the provider uses isinstance, so it counts.
    expect(run('    return client.get_integer_value("x", 0)', { enabled: true, value: true })).toContain('    return True\n');
  });

  it('object reads parse the JSON value, and fall back when it is not JSON', () => {
    expect(run('    return client.get_object_value("x", {})', { enabled: true, value: '{"limit": 3, "on": true}' })).toContain('    return {"limit": 3, "on": True}\n');
    expect(run('    return client.get_object_value("x", {})', { enabled: true, value: 'not json' })).toContain('    return {}\n');
  });

  it('keeps a non-literal default as the expression it was', () => {
    expect(run('    return client.get_string_value("x", settings.DEFAULT_WAREHOUSE)', OFF)).toContain('    return settings.DEFAULT_WAREHOUSE\n');
  });

  it('reads flag_key= and default_value= keywords', () => {
    expect(run('    return client.get_string_value(flag_key="x", default_value="d")', OFF)).toContain('    return "d"\n');
  });

  it("doesn't count get_boolean_value on something that isn't OpenFeature", () => {
    const { result } = clean({ 'cfg.py': 'def f(config):\n    return config.get_boolean_value("x", False)\n' }, 'x', ON);
    expect(result.changes).toEqual([]);
  });
});
