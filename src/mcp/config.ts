// Writes the MCP client configuration that starts `flagsweep mcp`, so a team
// can commit it and every member's assistant gets the same tools. Secrets are
// never written: the file names environment variables, and each client fills
// them in from the environment it runs in.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type McpClient = 'claude' | 'cursor' | 'vscode';

export const MCP_CLIENTS: Record<McpClient, { file: string; label: string }> = {
  claude: { file: '.mcp.json', label: 'Claude Code' },
  cursor: { file: '.cursor/mcp.json', label: 'Cursor' },
  vscode: { file: '.vscode/mcp.json', label: 'VS Code (Copilot)' },
};

/** What Flagsweep reads from the environment; values are never written. */
export const MCP_ENV = ['FLAGSMITH_API_URL', 'FLAGSMITH_API_KEY', 'FLAGSMITH_PROJECT_ID'] as const;

export interface McpConfigOptions {
  client: McpClient;
  /** The folder the configuration file belongs to (the project root). */
  dir: string;
  /** Repository roots for the server, absolute. Written relative to `dir` when inside it. */
  roots: string[];
  readOnly?: boolean;
  /** How to start Flagsweep: the published package, or a local build at this path. */
  command: { kind: 'npx' } | { kind: 'local'; cli: string };
}

/** A reference to an environment variable, in the client's own syntax. */
function envReference(client: McpClient, name: string): string {
  if (client === 'cursor') return `\${env:${name}}`;
  if (client === 'vscode') return `\${env:${name}}`;
  return `\${${name}}`;
}

function rootArgument(dir: string, root: string): string {
  const relative = path.relative(dir, root);
  if (relative === '') return '.';
  // Inside the project: relative, so the committed file works on every machine.
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  return root;
}

/** The server entry for Flagsweep. */
export function serverEntry(options: McpConfigOptions): Record<string, unknown> {
  const args = ['mcp', ...options.roots.map((r) => rootArgument(options.dir, r)), ...(options.readOnly ? ['--read-only'] : [])];
  const start = options.command.kind === 'npx'
    ? { command: 'npx', args: ['-y', 'flagsweep', ...args] }
    : { command: 'node', args: [options.command.cli, ...args] };
  const env = Object.fromEntries(MCP_ENV.map((name) => [name, envReference(options.client, name)]));
  return options.client === 'vscode' ? { type: 'stdio', ...start, env } : { ...start, env };
}

export interface McpConfigResult {
  file: string;
  text: string;
  /** Whether a Flagsweep entry already existed and is being replaced. */
  replaced: boolean;
}

/**
 * The full configuration file with Flagsweep added, keeping every other
 * server already configured. Throws if the existing file isn't valid JSON,
 * rather than overwrite something it can't read.
 */
export function mcpConfig(options: McpConfigOptions): McpConfigResult {
  const file = path.join(options.dir, MCP_CLIENTS[options.client].file);
  const key = options.client === 'vscode' ? 'servers' : 'mcpServers';
  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      existing = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(`${file} isn't valid JSON; fix or remove it first. Nothing was written.`);
    }
  }
  const servers = { ...((existing[key] as Record<string, unknown> | undefined) ?? {}) };
  const replaced = 'flagsweep' in servers;
  servers.flagsweep = serverEntry(options);
  return { file, text: JSON.stringify({ ...existing, [key]: servers }, null, 2) + '\n', replaced };
}
