import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { applySuggestions, changedFiles, flagNameFor, renderReview, reviewChanges, riskOf, statements } from '../src/review/index.js';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const CHECKOUT_BEFORE = `import flagsmith from 'flagsmith';

export async function chargeOrder(order: Order) {
  const gateway = connect();
  const amount = order.total;
  return gateway.charge(amount);
}

export function greet(name: string) {
  return 'hi ' + name;
}

export function badge() {
  if (flagsmith.hasFeature('new_badge')) {
    return 'new';
  }
  return 'old';
}
`;
const CHECKOUT_AFTER = CHECKOUT_BEFORE
  .replace('  const amount = order.total;\n  return gateway.charge(amount);', '  const amount = order.total - order.credit;\n  const fee = amount * 0.02;\n  return gateway.charge(amount + fee);')
  .replace("return 'hi ' + name;", "return 'hello ' + name;")
  .replace("    return 'new';", "    return 'new-discount';");

/** A repository on main, then a branch with the changes, like a pull request. */
function branch(files: Record<string, [string, string]>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-review-'));
  dirs.push(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'ignore' });
  const write = (version: 0 | 1) => {
    for (const [file, texts] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), texts[version]);
    }
  };
  git('init', '-q', '-b', 'main');
  write(0);
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-q', '-b', 'feature');
  write(1);
  git('commit', '-qam', 'change');
  return root;
}

describe('pull request review', () => {
  const root = branch({ 'src/checkout.ts': [CHECKOUT_BEFORE, CHECKOUT_AFTER] });
  const files = changedFiles(root, 'main');
  const findings = reviewChanges(files, scan(root).references);

  it('reports risky changes not behind a flag, credits gated ones, and ignores the harmless', () => {
    expect(findings.map((f) => [f.function, f.gated])).toEqual([['chargeOrder', false], ['badge', true]]);
    expect(findings[0]!.risks[0]).toMatch(/^touches money \(.*charge/);
    expect(findings.some((f) => f.function === 'greet')).toBe(false);
  });

  it('writes the flagged version: shared setup above the check, new code when on, old code otherwise', () => {
    const suggestion = findings[0]!.suggestion!;
    expect(suggestion.flag).toBe('checkout_charge_order_v2');
    expect(suggestion.body).toContain("  const gateway = connect();\n  if (flagsmith.hasFeature('checkout_charge_order_v2')) {\n    const amount = order.total - order.credit;");
    expect(suggestion.body).toContain('  } else {\n    const amount = order.total;\n    return gateway.charge(amount);\n  }');
    const text = renderReview(findings, { markdown: true });
    expect(text).toContain('### Flagsweep review: 1 risky change not behind a flag');
    expect(text).toContain('flagsweep rollout checkout_charge_order_v2 5 --env Production');
  });

  it('applies it, the result compiles, and a second review finds it behind the flag', () => {
    expect(applySuggestions(root, findings, files)).toEqual(['src/checkout.ts']);
    const written = readFileSync(path.join(root, 'src/checkout.ts'), 'utf8');
    // Messages only: the diagnostic objects hold the whole syntax tree, too big for a test diff.
    const diagnostics = (ts.transpileModule(written, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022 } }).diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(diagnostics).toEqual([]);
    const again = reviewChanges(changedFiles(root, 'main'), scan(root).references);
    expect(again.find((f) => f.function === 'chargeOrder')?.gated).toBe(true);
  });
});

describe('review helpers', () => {
  it('splits Python bodies into whole statements, keeping multi-line calls and else branches together', () => {
    const body = '    a = call(\n        1,\n    )\n    if a:\n        b = 1\n    else:\n        b = 2\n    return b';
    expect(statements('x.py', body)).toEqual(['    a = call(\n        1,\n    )', '    if a:\n        b = 1\n    else:\n        b = 2', '    return b']);
  });

  it('names the flag after the file and function, and recognises risky areas', () => {
    expect(flagNameFor('pricing/pricing.py', 'quote')).toBe('pricing_quote_v2');
    expect(flagNameFor('src/auth.ts', 'AuthService.resetPassword')).toBe('auth_reset_password_v2');
    expect(riskOf('src/users.ts', 'removeUser', 'await db.users.delete(id)', 1)).toEqual(['touches deleting data (delete)']);
    expect(riskOf('src/ui.ts', 'title', "return 'Hi'", 2)).toEqual([]);
  });

  it('handles Windows line endings', () => {
    const root = branch({ 'app.py': ['def total(price):\r\n    tax = 0.1\r\n    return price\r\n', 'def total(price):\r\n    tax = 0.1\r\n    return price * (1 + tax)\r\n'] });
    const files = changedFiles(root, 'main');
    const findings = reviewChanges(files, []);
    applySuggestions(root, findings, files);
    const written = readFileSync(path.join(root, 'app.py'), 'utf8');
    expect(written).toBe('def total(price):\r\n    tax = 0.1\r\n    if flagsmith.get_environment_flags().is_feature_enabled("app_total_v2"):\r\n        return price * (1 + tax)\r\n    else:\r\n        return price\r\n');
  });
});
