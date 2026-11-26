import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AuditResult, FlagReport } from '../src/analyze/classify.js';
import { renderSweep, sweep } from '../src/sweep.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const CHECKOUT = "import flagsmith from '@flagsmith/flagsmith';\n\nexport function label() {\n  if (flagsmith.hasFeature('new_checkout')) {\n    return 'new';\n  }\n  return 'old';\n}\n";
const SEARCH = "import flagsmith from '@flagsmith/flagsmith';\n\nexport function search(q: string) {\n  return flagsmith.hasFeature('search_v2') ? 'v2:' + q : 'v1:' + q;\n}\n";

function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-sweep-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'checkout.ts'), CHECKOUT);
  writeFileSync(path.join(root, 'src', 'search.ts'), SEARCH);
  return root;
}

const report = (flag: string, extra: Partial<FlagReport> = {}): FlagReport => ({
  flag,
  status: 'stale',
  severity: 'action',
  references: [{ flag } as FlagReport['references'][number]],
  resolved: { enabled: true, value: null },
  reasons: [`Every user gets enabled; unchanged for 120 days.`],
  blockers: [],
  mismatches: [],
  ...extra,
});
const audit = (flags: FlagReport[]) => ({ flags } as unknown as AuditResult);

describe('sweep', () => {
  it('removes every finished flag, keeping what users get today, and writes nothing without write', () => {
    const root = repo();
    const flags = audit([report('new_checkout'), report('search_v2'), report('dark_mode', { status: 'live' })]);
    const dry = sweep(flags, { roots: [root], write: false });
    expect(dry.swept.map((s) => s.flag)).toEqual(['new_checkout', 'search_v2']);
    expect(readFileSync(path.join(root, 'src', 'checkout.ts'), 'utf8')).toBe(CHECKOUT);

    sweep(flags, { roots: [root], write: true });
    expect(readFileSync(path.join(root, 'src', 'checkout.ts'), 'utf8')).toBe("export function label() {\n  return 'new';\n}\n");
    expect(readFileSync(path.join(root, 'src', 'search.ts'), 'utf8')).not.toContain('search_v2');
  });

  it('leaves alone, with the reason, flags with mismatches or blockers, and holds back past the limit', () => {
    const root = repo();
    const result = sweep(audit([
      report('new_checkout', { mismatches: [{ kind: 'exposure', file: 'src/cart.tsx', line: 5, message: 'records no exposure.', units: [] }] }),
      report('search_v2', { blockers: ['An experiment on it is still running.'] }),
    ]), { roots: [root], write: true });
    expect(result.swept).toEqual([]);
    expect(result.skipped).toEqual([
      { flag: 'new_checkout', why: ['`src/cart.tsx:5` records no exposure.', 'Fix that first.'] },
      { flag: 'search_v2', why: ['An experiment on it is still running.'] },
    ]);
    expect(readFileSync(path.join(root, 'src', 'checkout.ts'), 'utf8')).toBe(CHECKOUT);

    const limited = sweep(audit([report('new_checkout'), report('search_v2')]), { roots: [repo()], write: false, limit: 1 });
    expect(limited.swept.map((s) => s.flag)).toEqual(['new_checkout']);
    expect(limited.skipped[0]!.why[0]).toMatch(/at most 1 flags per pull request/);
  });

  it('writes a pull request that states the evidence, what is left, and how to archive after the deploy', () => {
    const root = repo();
    const result = sweep(audit([
      report('new_checkout', { status: 'concluded', resolved: { enabled: true, value: 'buy_now', variant: 'buy_now' }, reasons: ['"buy_now" has a 99.01% chance to beat control.'] }),
      report('search_v2', { blockers: ['Still running.'] }),
    ]), { roots: [root], write: false });
    const { title, body } = renderSweep(result, { roots: [root], showDiffs: true });
    expect(title).toBe('Remove the finished feature flag new_checkout');
    expect(body).toContain('### `new_checkout`: everyone gets the winning variant "buy_now"');
    expect(body).toContain('- "buy_now" has a 99.01% chance to beat control.');
    expect(body).toContain('```diff');
    expect(body).toContain('- `search_v2`: Still running.');
    expect(body).toContain('npx flagsweep archive new_checkout');
    expect(body).toContain('Merging this pull request is the approval.');
  });
});
