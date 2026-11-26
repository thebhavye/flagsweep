import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ResolvedState } from '../src/analyze/classify.js';
import { findMismatches, type Served } from '../src/analyze/mismatch.js';
import { planClean } from '../src/clean/index.js';
import { scan } from '../src/scan/index.js';
import { ref } from './helpers.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-of-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const SERVER = `import { OpenFeature } from '@openfeature/server-sdk';
const client = OpenFeature.getClient();

export async function limit() {
  const max = await client.getNumberValue('max_items', 10);
  return max;
}

export async function tier() {
  return (await client.getStringValue('shipping_tier', 'standard')) === 'express';
}

export function unawaited() {
  return client.getNumberValue('max_items', 10).then((n) => n * 2);
}
`;

const BANNER = `import { useBooleanFlagValue, useNumberFlagValue } from '@openfeature/react-sdk';

export function Banner() {
  const percent = useNumberFlagValue('discount_percent', 0);
  if (!useBooleanFlagValue('show_banner', false)) return null;
  return <p>{percent}% off</p>;
}
`;

const UNKNOWN = `export function read(featureClient: { getStringValue(k: string, d: string): string }) {
  return featureClient.getStringValue('shipping_tier', 'standard');
}

export function unrelated(map: { getStringValue(k: string, d: string): string }) {
  // Not OpenFeature: no import, and the receiver doesn't say so.
  return map.getStringValue('colour', 'red');
}
`;

describe('JavaScript OpenFeature reads', () => {
  const root = project({ 'src/server.ts': SERVER, 'src/banner.tsx': BANNER, 'src/unknown.ts': UNKNOWN });
  const refs = scan(root).references.map((r) => `${r.file}:${r.line} ${r.method} ${r.flag} ${r.read} ${r.runtime} ${r.expects ?? '-'} ${JSON.stringify(r.fallback)}`);

  it('records the provider from the imports, the requested type and the literal default', () => {
    expect(refs).toContain('src/server.ts:5 getNumberValue max_items value_or_default node number 10');
    expect(refs).toContain('src/server.ts:10 getStringValue shipping_tier value_or_default node string "standard"');
    expect(refs).toContain('src/banner.tsx:4 useNumberFlagValue discount_percent value_or_default web number 0');
    expect(refs).toContain('src/banner.tsx:5 useBooleanFlagValue show_banner enabled web - undefined');
  });

  it("marks the provider unknown without an import, and ignores look-alikes that aren't OpenFeature", () => {
    expect(refs).toContain('src/unknown.ts:2 getStringValue shipping_tier value_or_default js string "standard"');
    expect(refs.some((r) => r.includes('colour'))).toBe(false);
  });

  it('takes the provider from package.json when a file has no OpenFeature import', () => {
    const withPackage = project({ 'package.json': JSON.stringify({ dependencies: { '@openfeature/flagsmith-client-provider': '0.3.0' } }), 'src/unknown.ts': UNKNOWN });
    expect(scan(withPackage).references[0]!.runtime).toBe('web');
  });
});

describe('cleaning JavaScript OpenFeature reads', () => {
  const on = (value: ResolvedState['value']): ResolvedState => ({ enabled: true, value });

  it('inlines an awaited Node read as the provider converts it, and refuses an un-awaited promise', () => {
    const root = project({ 'src/server.ts': SERVER });
    const { changes, refusals } = planClean(root, 'max_items', on('25'));
    expect(changes[0]!.after).toContain('export async function limit() {\n  return 25;\n}');
    expect(refusals.map((r) => r.reason)).toEqual(['the server SDK returns a promise here, which is used without await']);
  });

  it('inlines the default when the provider falls back, and folds what compares with it', () => {
    const root = project({ 'src/server.ts': SERVER.replace(/export function unawaited[\s\S]*/, '') });
    const { changes } = planClean(root, 'shipping_tier', { enabled: false, value: 'express' });
    // Disabled: the Node provider returns the default "standard", so the comparison is false.
    expect(changes[0]!.after).toContain('export async function tier() {\n  return false;\n}');
  });

  it("follows the web provider, which returns the value even when the flag is off", () => {
    const root = project({ 'src/banner.tsx': BANNER });
    const { changes } = planClean(root, 'discount_percent', { enabled: false, value: 15 });
    expect(changes[0]!.after).toContain('<p>{15}% off</p>');
    expect(changes[0]!.after).not.toContain('useNumberFlagValue');
  });

  it("refuses when the provider isn't known and the two would differ", () => {
    // Not awaited: it could be a server-SDK promise.
    expect(planClean(project({ 'src/unknown.ts': UNKNOWN }), 'shipping_tier', { enabled: false, value: 'express' }).refusals[0]!.reason)
      .toMatch(/whether it uses the server SDK \(a promise\) or the web SDK/);
    // Awaited, but disabled: Node gives the default, web gives the value.
    const awaited = 'export async function read(featureClient: any) {\n  return await featureClient.getStringValue(\'shipping_tier\', \'standard\');\n}\n';
    const { refusals } = planClean(project({ 'src/unknown.ts': awaited }), 'shipping_tier', { enabled: false, value: 'express' });
    expect(refusals[0]!.reason).toMatch(/Node and web providers resolve this value differently/);
  });
});

describe('mismatches only some providers have', () => {
  const served = (enabled: boolean, value: Served['value']): Served[] => [{ environment: 'Production', source: 'environment default', enabled, value }];

  it('reports a lossy parseFloat on Node', () => {
    const [m] = findMismatches([ref('max_items', { method: 'getNumberValue', read: 'value_or_default', expects: 'number', runtime: 'node', fallback: 10 })], served(true, '1,000'), { complete: true });
    expect(m!.message).toBe(`getNumberValue() reads "1,000" as 1 in Production: Flagsmith's Node provider converts with parseFloat, which stops at the first character that isn't part of a number.`);
  });

  it('reports a value the web provider returns for a disabled flag', () => {
    const [m] = findMismatches([ref('discount_percent', { method: 'useNumberFlagValue', read: 'value_or_default', expects: 'number', runtime: 'web', fallback: 0 })], served(false, 15), { complete: true });
    expect(m!.kind).toBe('disabled');
    expect(m!.message).toMatch(/off in Production, but useNumberFlagValue\(\) still gets 15/);
  });

  it('reports a frontend and a backend that read the same value differently', () => {
    const banner = ref('discount_percent', { file: 'src/banner.tsx', line: 4, method: 'useNumberFlagValue', read: 'value_or_default', expects: 'number', runtime: 'web', fallback: 0 });
    const pricing = ref('discount_percent', { file: 'pricing.py', line: 14, language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', runtime: 'python', fallback: 0 });
    const found = findMismatches([banner, pricing], served(true, '12.5'), { complete: true });
    const disagreement = found.find((m) => m.kind === 'disagreement')!;
    expect(disagreement.message).toMatch(/^For "12.5" in Production, src\/banner.tsx:4 gets 12.5 but pricing.py:14 gets 0\./);
    // At a whole number they agree, and nothing is reported.
    expect(findMismatches([banner, pricing], served(true, 10), { complete: true })).toEqual([]);
  });
});
