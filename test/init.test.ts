import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import { createFlags, declaredFlags, planFlags, scaffold } from '../src/init/index.js';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const target = () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'flagsweep-init-'));
  dirs.push(parent);
  return path.join(parent, 'acme-app');
};

describe('flagsweep init', () => {
  it('writes the starter with its dotfiles, the app name, and an MCP configuration without keys', () => {
    const dir = target();
    const files = scaffold(dir, 'acme-app');
    expect(files).toEqual(['.env.example', '.github/workflows/flags.yml', '.gitignore', '.mcp.json', 'README.md', 'flagsmith.flags.json', 'package.json', 'src/flags.js', 'src/server.js']);
    expect(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name).toBe('acme-app');
    expect(readFileSync(path.join(dir, 'README.md'), 'utf8')).toMatch(/^# acme-app/);
    expect(readFileSync(path.join(dir, '.mcp.json'), 'utf8')).toContain('"FLAGSMITH_API_KEY": "${FLAGSMITH_API_KEY}"');
    expect(existsSync(path.join(dir, 'gitignore'))).toBe(false);
  });

  it("reads its flags through helpers Flagsweep follows, with exposures recorded for the experiment", () => {
    const dir = target();
    scaffold(dir, 'acme-app');
    const refs = scan(dir);
    expect(refs.references.map((r) => `${r.flag} ${r.method}`).sort()).toEqual(['new_welcome isOn', 'signup_cta variant']);
    expect(refs.wrappers.map((w) => `${w.name} → ${w.wraps}`).sort()).toEqual(['isOn → isFeatureEnabled', 'variant → getExperimentFlag']);
  });

  it('refuses a folder that already has files', () => {
    const dir = target();
    scaffold(dir, 'acme-app');
    expect(() => scaffold(dir, 'acme-app')).toThrow(/isn't empty/);
  });

  it('creates only the declared flags Flagsmith is missing, with their variants', async () => {
    const dir = target();
    scaffold(dir, 'acme-app');
    const writes: string[] = [];
    const client = {
      listFeatures: async () => [{ id: 1, name: 'new_welcome' }],
      createFeature: async (_p: number, f: { name: string; default_enabled: boolean; initial_value?: string }) => { writes.push(`feature ${f.name} ${f.default_enabled ? 'on' : 'off'} ${f.initial_value ?? ''}`.trim()); return { id: 2, name: f.name }; },
      createMultivariateOption: async (_p: number, id: number, o: { key: string }) => { writes.push(`variant ${o.key} on ${id}`); },
    } as unknown as FlagsmithClient;
    const plan = await planFlags(client, 1, declaredFlags(dir));
    expect(plan.existing).toEqual(['new_welcome']);
    await createFlags(client, 1, plan.create);
    expect(writes).toEqual(['feature signup_cta on sign_up', 'variant start_free on 2']);
  });

  it('fails clearly without a flags file', () => {
    const dir = target();
    writeFileSync(dir + '.txt', '');
    expect(() => declaredFlags(path.dirname(dir))).toThrow(/No flagsmith.flags.json/);
  });
});
