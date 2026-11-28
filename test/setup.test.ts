import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { setupFindings } from '../src/analyze/setup.js';
import { scan } from '../src/scan/index.js';

const kinds = (files: Record<string, string>) =>
  setupFindings(Object.entries(files).map(([file, text]) => ({ file, text }))).map((f) => `${f.kind} ${f.file}:${f.line}`);

const NODE_OK = `import { Flagsmith } from '@flagsmith/nodejs';
const flagsmith = new Flagsmith({
  environmentKey: process.env.KEY,
  apiUrl: 'https://flags.example.com/api/v1/',
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: 'https://flags.example.com/api/' },
});
export const cta = (user) => flagsmith.getExperimentFlag('cta', user.id);
`;

describe('experiment setup the SDK needs', () => {
  it('passes a correct self-hosted Node setup with a stable identity', () => {
    expect(kinds({ 'server.js': NODE_OK })).toEqual([]);
  });

  it('catches events left off when the code records exposures or conversions (Node throws)', () => {
    const off = NODE_OK.replace('  enableEvents: true,\n', '').replace(/  eventProcessorConfig.*\n/, '');
    expect(kinds({ 'server.js': off })).toEqual(['events-off server.js:2']);
    expect(kinds({ 'server.js': NODE_OK.replace('enableEvents: true', 'enableEvents: false') })).toEqual(['events-off server.js:2']);
    // No experiment calls anywhere: events being off is fine.
    expect(kinds({ 'server.js': off.replace(/export const cta.*\n/, '') })).toEqual([]);
  });

  it('catches events going to Flagsmith Cloud from a self-hosted setup', () => {
    const cloud = NODE_OK.replace(/  eventProcessorConfig.*\n/, '');
    const [finding] = setupFindings([{ file: 'server.js', text: cloud }]);
    expect(finding?.kind).toBe('events-to-cloud');
    expect(finding?.message).toContain('Points at a self-hosted Flagsmith');
    expect(finding?.hint).toContain('eventsApiUrl');
    // Flagsmith Cloud itself: nothing to set.
    expect(kinds({ 'server.js': cloud.replace("'https://flags.example.com/api/v1/'", "'https://edge.api.flagsmith.com/api/v1/'") })).toEqual([]);
    expect(kinds({ 'server.js': cloud.replace(/  apiUrl.*\n/, '') })).toEqual([]);
    // An address from configuration can't be told: it says "if".
    const fromEnv = setupFindings([{ file: 'server.js', text: cloud.replace("'https://flags.example.com/api/v1/'", 'process.env.FLAGSMITH_URL') }]);
    expect(fromEnv[0]?.message).toMatch(/^If apiUrl is a self-hosted Flagsmith/);
  });

  it('checks the Python SDK the same way', () => {
    const py = (config: string) => `from flagsmith import Flagsmith\nclient = Flagsmith(environment_key=KEY, api_url="https://flags.example.com/api/v1/"${config})\ndef cta(user):\n    return client.get_experiment_flag("cta", user.id)\n`;
    expect(kinds({ 'app.py': py('') })).toEqual(['events-off app.py:2']);
    expect(kinds({ 'app.py': py(', enable_events=True') })).toEqual(['events-to-cloud app.py:2']);
    expect(kinds({ 'app.py': py(', enable_events=True, event_processor_config=EventProcessorConfig(events_api_url="https://flags.example.com/api/")') })).toEqual([]);
  });

  it('catches an identity made up on each call, and leaves stored ones alone', () => {
    const page = (id: string) => `import { Flagsmith } from '@flagsmith/nodejs';\nconst fs = new Flagsmith({ environmentKey: K, enableEvents: true });\nexport async function page(req) {\n  const userId = ${id};\n  return fs.getExperimentFlag('cta', userId);\n}\n`;
    expect(kinds({ 'page.js': page("'anon_' + Math.random().toString(36).slice(2)") })).toEqual(['random-identity page.js:5']);
    expect(kinds({ 'page.js': page('crypto.randomUUID()') })).toEqual(['random-identity page.js:5']);
    expect(kinds({ 'page.js': page('req.cookies.visitor ?? crypto.randomUUID()') })).toEqual([]);
    expect(kinds({ 'page.js': page('req.user.id') })).toEqual([]);
    // Browser SDK: flagsmith.identify(), but not some analytics library's identify().
    expect(kinds({ 'app.js': "import flagsmith from 'flagsmith';\nflagsmith.identify('anon_' + Math.random());\n" })).toEqual(['random-identity app.js:2']);
    expect(kinds({ 'app.js': "analytics.identify('anon_' + Math.random());\n" })).toEqual([]);
    expect(kinds({ 'app.py': 'import uuid\ndef cta(client):\n    return client.get_experiment_flag("cta", str(uuid.uuid4()))\n' })).toEqual(['random-identity app.py:3']);
  });
});

describe('in a scan', () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it('reports them with paths relative to the root', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-setup-'));
    dirs.push(root);
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'server.js'), NODE_OK.replace(/  eventProcessorConfig.*\n/, ''));
    expect(scan(root).setup?.map((s) => `${s.kind} ${s.file}`)).toEqual(['events-to-cloud src/server.js']);
  });
});
