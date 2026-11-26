import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { classify } from '../src/analyze/classify.js';
import { CONTRACT_START } from '../src/analyze/contract.js';
import type { FlagsmithClient } from '../src/flagsmith/client.js';
import type { Feature } from '../src/flagsmith/types.js';
import { startGuard } from '../src/guard/server.js';
import { scanAll, uniqueLabels } from '../src/scan/index.js';
import { SnapshotBuilder } from './helpers.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A workspace with a React repo and a Python repo side by side. */
function workspace() {
  const top = mkdtempSync(path.join(tmpdir(), 'flagsweep-multi-'));
  dirs.push(top);
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
    writeFileSync(path.join(top, file), text);
  };
  write('web/src/banner.tsx', "import { useNumberFlagValue } from '@openfeature/react-sdk';\n\nexport function Banner() {\n  const percent = useNumberFlagValue('discount_percent', 0);\n  return <p>{percent}% off</p>;\n}\n");
  write('api/pricing.py', 'from openfeature import api\n\n\ndef quote(total, context):\n    discount = api.get_client().get_integer_value("discount_percent", 0, context)\n    return total * (1 - discount / 100)\n');
  return { web: path.join(top, 'web'), api: path.join(top, 'api') };
}

describe('several repositories as one code base', () => {
  it('names each repository by its folder, adding parents only where two collide', () => {
    expect(uniqueLabels([path.join('a', 'web'), path.join('b', 'web'), path.join('c', 'api')])).toEqual(['a/web', 'b/web', 'api']);
    expect(uniqueLabels([path.join('x', 'web')])).toEqual(['web']);
  });

  it('scans both, with each read prefixed by its repository', () => {
    const { web, api } = workspace();
    const result = scanAll([web, api]);
    expect(result.references.map((r) => `${r.file}:${r.line} ${r.method} ${r.runtime}`)).toEqual([
      'web/src/banner.tsx:4 useNumberFlagValue web',
      'api/pricing.py:5 get_integer_value python',
    ]);
    expect(scanAll([web]).references[0]!.file).toBe('src/banner.tsx'); // one root: paths unchanged
  });

  it('finds a frontend and a backend in different repositories disagreeing', () => {
    const { web, api } = workspace();
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.everywhere(f, { value: '12.5' });
    const report = classify(scanAll([web, api]), b.build()).flags.find((x) => x.flag === 'discount_percent')!;
    const disagreement = report.mismatches.find((m) => m.kind === 'disagreement')!;
    expect(disagreement.message).toMatch(/web\/src\/banner.tsx:4 gets 12.5 but api\/pricing.py:5 gets 0|api\/pricing.py:5 gets 0 but web\/src\/banner.tsx:4 gets 12.5/);
  });
});

describe('the guard keeps the dashboard notes current', () => {
  it('writes each flag\'s notes at start, keeping what people wrote', async () => {
    const { web, api } = workspace();
    const feature = { id: 1, name: 'discount_percent', description: 'Owned by growth.', tags: [], is_archived: false } as unknown as Feature;
    const updates: { id: number; description?: string }[] = [];
    const client = {
      listFeatures: async () => [feature],
      updateFeature: async (_p: number, id: number, patch: { description?: string }) => {
        updates.push({ id, ...patch });
        feature.description = patch.description ?? feature.description;
        return feature;
      },
    } as unknown as FlagsmithClient;
    const guard = await startGuard({ roots: [web, api], client, projectId: 1, port: 0, describe: true, log: () => {} });
    try {
      expect(updates).toHaveLength(1);
      expect(updates[0]!.description).toMatch(/^Owned by growth\.\n\n/);
      expect(updates[0]!.description).toContain(CONTRACT_START);
      expect(updates[0]!.description).toContain('web/src/banner.tsx:4 useNumberFlagValue()');
      expect(updates[0]!.description).toContain('api/pricing.py:5 get_integer_value()');
    } finally {
      await guard.close();
    }
  });
});
