import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { fromAudit } = createRequire(import.meta.url)('../vscode/lib.js') as { fromAudit: (audit: unknown) => { lenses: { file: string; line: number; text: string }[]; diagnostics: { file: string; line: number; severity: string; message: string }[]; hovers: { file: string; line: number; markdown: string }[]; summary: string } };

const ref = (flag: string, file: string, line: number) => ({ flag, file, line, method: 'm', read: 'value' });
const audit = {
  flags: [
    {
      flag: 'discount_percent', status: 'live', severity: 'error',
      references: [ref('discount_percent', 'pricing.py', 14), ref('discount_percent', 'src/banner.tsx', 5)],
      mismatches: [{ kind: 'type', file: 'pricing.py', line: 14, message: 'get_integer_value() asks for an integer, but Flagsmith serves the string "12.5".', hint: 'Use a whole number.', units: [] }],
      reasons: ['Values differ between environments.'], blockers: [],
    },
    {
      flag: 'checkout_button', status: 'experimenting', severity: 'error',
      references: [ref('checkout_button', 'src/cart.tsx', 5)],
      mismatches: [{ kind: 'exposure', file: 'src/cart.tsx', line: 5, message: 'records no exposure.', units: [] }],
      reasons: [], blockers: [],
    },
    { flag: 'serch_v2', status: 'missing', severity: 'error', references: [ref('serch_v2', 'src/server.ts', 24)], mismatches: [], reasons: ['Did you mean search_v2?'], blockers: [] },
    { flag: 'new_checkout', status: 'stale', severity: 'action', references: [ref('new_checkout', 'src/checkout.tsx', 9)], mismatches: [], reasons: ['Every user gets enabled.'], blockers: [] },
  ],
  values: {
    discount_percent: { Development: { enabled: true, value: 10, overrides: 0 }, Production: { enabled: true, value: '12.5', overrides: 1 } },
    checkout_button: { Production: { enabled: true, value: 'checkout', overrides: 1 } },
    new_checkout: { Production: { enabled: true, value: null, overrides: 0 } },
  },
};

describe('VS Code extension view', () => {
  const view = fromAudit(audit);

  it('puts the live value per environment above every read', () => {
    expect(view.lenses).toContainEqual({ file: 'src/banner.tsx', line: 5, text: 'discount_percent  Development: ● 10  ·  Production: ● "12.5" +1 override  ·  live' });
    expect(view.lenses).toContainEqual({ file: 'src/server.ts', line: 24, text: 'serch_v2  not in Flagsmith: always off  ·  missing' });
  });

  it('underlines broken reads as errors, unmeasured experiment reads as warnings, finished flags as info', () => {
    const at = (file: string, line: number) => view.diagnostics.filter((d) => d.file === file && d.line === line).map((d) => d.severity);
    expect(at('pricing.py', 14)).toEqual(['error']);
    expect(at('src/banner.tsx', 5)).toEqual([]);
    expect(at('src/cart.tsx', 5)).toEqual(['warning']);
    expect(at('src/server.ts', 24)).toEqual(['error']);
    expect(at('src/checkout.tsx', 9)).toEqual(['info']);
    expect(view.diagnostics.find((d) => d.file === 'src/checkout.tsx')!.message).toContain('flagsweep clean new_checkout');
  });

  it('explains it on hover, and summarises in the status bar', () => {
    const hover = view.hovers.find((h) => h.file === 'pricing.py')!.markdown;
    expect(hover).toContain('- Production: `● "12.5" +1 override`');
    expect(hover).toContain('❌ `pricing.py:14` get_integer_value() asks for an integer');
    expect(view.summary).toBe('$(error) Flagsweep: 3 flags with problems');
  });
});
