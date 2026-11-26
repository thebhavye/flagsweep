import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scan } from '../src/scan/index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-mono-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

// The layout of bcgov/mds, where these were found: each web app has its own
// tsconfig whose `paths` point into a shared package, and an exact alias for
// the package itself sits next to its `/*` form.
const SHARED = {
  'services/common/src/index.ts': "export const VERSION = '1';\n",
  'services/common/src/utils/featureFlag.ts': "export enum Feature {\n  TSF_V2 = 'tsf_v2',\n  MULTIPART_UPLOAD = 'multipart_upload',\n}\n",
};
const READ = "import { isFeatureEnabled } from '@flagsmith/flagsmith';\nimport { Feature } from '@mds/common/utils/featureFlag';\n\nexport const on = isFeatureEnabled(Feature.TSF_V2);\n";

describe('monorepos', () => {
  it("resolves each package's own tsconfig paths, and an exact alias matches only itself", () => {
    const root = project({
      ...SHARED,
      'services/core-web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@mds/common': ['../common/src'], '@mds/common/*': ['../common/src/*'] } } }),
      'services/core-web/src/page.tsx': READ,
    });
    const result = scan(root);
    expect(result.references.map((r) => `${r.file} ${r.flag} ${r.resolution}`)).toEqual(['services/core-web/src/page.tsx tsf_v2 constant']);
    expect(result.dynamic).toEqual([]);
  });

  it('follows extends to paths declared in a shared base config, relative to that config', () => {
    const root = project({
      ...SHARED,
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { paths: { '@mds/common/*': ['services/common/src/*'] } } }),
      'services/minespace-web/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json', compilerOptions: { jsx: 'react' } }),
      'services/minespace-web/src/page.tsx': READ,
    });
    expect(scan(root).references.map((r) => r.flag)).toEqual(['tsf_v2']);
  });

  it('prefers the longest matching pattern, as TypeScript does', () => {
    const root = project({
      ...SHARED,
      'services/web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@mds/*': ['missing/*'], '@mds/common/*': ['../common/src/*'] } } }),
      'services/web/src/page.tsx': READ,
    });
    expect(scan(root).references.map((r) => r.flag)).toEqual(['tsf_v2']);
  });
});
