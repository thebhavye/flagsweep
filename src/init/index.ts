// `flagsweep init`: a new app with Flagsmith wired in the way that keeps it
// checkable: flags read through helpers that record experiment exposures,
// the flags it needs declared in flagsmith.flags.json (and created in
// Flagsmith on request), CI checks and an MCP configuration included.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { mcpConfig } from '../mcp/config.js';

export const TEMPLATES = ['express'] as const;
export type Template = (typeof TEMPLATES)[number];

/** Where the templates live: next to dist/ in the repository and the npm package. */
export function templateDir(template: Template): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', template);
}

export interface DeclaredFlag {
  name: string;
  description?: string;
  enabled: boolean;
  value?: string;
  variants?: string[];
}

/** Copy a template into `dir`, which must not exist or be empty. Returns the files written. */
export function scaffold(dir: string, name: string, template: Template = 'express'): string[] {
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} isn't empty. Pick a new folder.`);
  mkdirSync(dir, { recursive: true });
  cpSync(templateDir(template), dir, { recursive: true });
  // npm leaves dotfiles out of packages, so they're stored without the dot.
  for (const [from, to] of [['gitignore', '.gitignore'], ['github', '.github']] as const) {
    if (existsSync(path.join(dir, from))) renameSync(path.join(dir, from), path.join(dir, to));
  }
  const written: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(path.join(dir, rel))) {
      const file = path.join(rel, entry);
      if (statSync(path.join(dir, file)).isDirectory()) walk(file);
      else {
        const full = path.join(dir, file);
        const text = readFileSync(full, 'utf8');
        if (text.includes('{{name}}')) writeFileSync(full, text.split('{{name}}').join(name));
        written.push(file.split(path.sep).join('/'));
      }
    }
  };
  walk('');
  const mcp = mcpConfig({ client: 'claude', dir, roots: [dir], command: { kind: 'npx' } });
  writeFileSync(mcp.file, mcp.text);
  written.push('.mcp.json');
  return written.sort();
}

export function declaredFlags(dir: string): DeclaredFlag[] {
  const file = path.join(dir, 'flagsmith.flags.json');
  if (!existsSync(file)) throw new Error(`No flagsmith.flags.json in ${dir}.`);
  return (JSON.parse(readFileSync(file, 'utf8')) as { flags: DeclaredFlag[] }).flags;
}

/** Which declared flags Flagsmith is missing, and what creating them involves. */
export async function planFlags(client: FlagsmithClient, projectId: number, flags: DeclaredFlag[]): Promise<{ create: DeclaredFlag[]; existing: string[] }> {
  const features = await client.listFeatures(projectId);
  const names = new Set(features.map((f) => f.name));
  return { create: flags.filter((f) => !names.has(f.name)), existing: flags.filter((f) => names.has(f.name)).map((f) => f.name) };
}

/** Create the missing flags, with their variants. New flags start as declared: a rollout off, an experiment on its control. */
export async function createFlags(client: FlagsmithClient, projectId: number, flags: DeclaredFlag[]): Promise<string[]> {
  const created: string[] = [];
  for (const flag of flags) {
    const feature = await client.createFeature(projectId, { name: flag.name, default_enabled: flag.enabled, initial_value: flag.value, description: flag.description ?? null });
    for (const value of flag.variants ?? []) {
      await client.createMultivariateOption(projectId, feature.id, { type: 'unicode', string_value: value, key: value, default_percentage_allocation: 0 });
    }
    created.push(flag.name);
  }
  return created;
}
