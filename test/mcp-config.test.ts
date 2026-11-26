import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mcpConfig } from '../src/mcp/config.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const project = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flagsweep-mcpconfig-'));
  dirs.push(dir);
  return dir;
};

describe('mcp-config', () => {
  it('writes Claude Code configuration that names environment variables and holds no keys', () => {
    const dir = project();
    const result = mcpConfig({ client: 'claude', dir, roots: [dir, path.join(dir, 'services', 'api')], command: { kind: 'npx' } });
    expect(result.file).toBe(path.join(dir, '.mcp.json'));
    expect(JSON.parse(result.text)).toEqual({
      mcpServers: {
        flagsweep: {
          command: 'npx',
          args: ['-y', 'flagsweep', 'mcp', '.', 'services/api'],
          env: { FLAGSMITH_API_URL: '${FLAGSMITH_API_URL}', FLAGSMITH_API_KEY: '${FLAGSMITH_API_KEY}', FLAGSMITH_PROJECT_ID: '${FLAGSMITH_PROJECT_ID}' },
        },
      },
    });
  });

  it("uses each client's own file, key and variable syntax", () => {
    const dir = project();
    const cursor = JSON.parse(mcpConfig({ client: 'cursor', dir, roots: [dir], readOnly: true, command: { kind: 'npx' } }).text);
    expect(cursor.mcpServers.flagsweep.env.FLAGSMITH_API_KEY).toBe('${env:FLAGSMITH_API_KEY}');
    expect(cursor.mcpServers.flagsweep.args).toEqual(['-y', 'flagsweep', 'mcp', '.', '--read-only']);
    const vscode = mcpConfig({ client: 'vscode', dir, roots: [dir], command: { kind: 'local', cli: '/opt/flagsweep/dist/cli.js' } });
    expect(vscode.file).toBe(path.join(dir, '.vscode', 'mcp.json'));
    expect(JSON.parse(vscode.text).servers.flagsweep).toMatchObject({ type: 'stdio', command: 'node', args: ['/opt/flagsweep/dist/cli.js', 'mcp', '.'] });
  });

  it('keeps the servers already configured, replaces only its own entry, and refuses a file it cannot read', () => {
    const dir = project();
    writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' }, flagsweep: { command: 'old' } } }));
    const result = mcpConfig({ client: 'claude', dir, roots: [dir], command: { kind: 'npx' } });
    expect(result.replaced).toBe(true);
    const servers = JSON.parse(result.text).mcpServers;
    expect(servers.github).toEqual({ command: 'gh-mcp' });
    expect(servers.flagsweep.command).toBe('npx');

    mkdirSync(path.join(dir, '.cursor'));
    writeFileSync(path.join(dir, '.cursor', 'mcp.json'), '{ not json');
    expect(() => mcpConfig({ client: 'cursor', dir, roots: [dir], command: { kind: 'npx' } })).toThrow(/isn't valid JSON/);
  });

  it('keeps a root outside the project absolute', () => {
    const dir = project();
    const other = project();
    const args = JSON.parse(mcpConfig({ client: 'claude', dir, roots: [dir, other], command: { kind: 'npx' } }).text).mcpServers.flagsweep.args;
    expect(args.slice(-2)).toEqual(['.', other]);
  });
});
