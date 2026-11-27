// Adds the Flagsweep gate to a project's Claude Code settings, keeping every
// other setting and hook as it is.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface GateInstallOptions {
  dir: string;
  roots: string[];
  command: { kind: 'npx' } | { kind: 'local'; cli: string };
  matcher: string;
}

interface HookEntry { matcher?: string; hooks?: { type: string; command: string }[] }

const quote = (value: string) => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);

export function gateCommand(options: GateInstallOptions): string {
  const roots = options.roots.map((root) => {
    const relative = path.relative(options.dir, root);
    return relative === '' ? '.' : !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : root;
  });
  // The light hook entry (it exits at once for calls that aren't flag changes), not the full CLI.
  const start = options.command.kind === 'npx' ? ['npx', '-y', '-p', 'flagsweep', 'flagsweep-gate'] : ['node', path.join(path.dirname(options.command.cli), 'gate', 'hook.js')];
  // Claude Code runs hook commands through a POSIX shell, Git Bash on Windows,
  // which would eat backslashes: Windows paths go in with forward slashes.
  return [...start, ...roots].map((part) => quote(part.replace(/\\/g, '/'))).join(' ');
}

export function installGateHook(options: GateInstallOptions): { file: string; replaced: boolean } {
  const file = path.join(options.dir, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(`${file} isn't valid JSON; fix it first. Nothing was written.`);
    }
  }
  const hooks = { ...((settings.hooks as Record<string, HookEntry[]> | undefined) ?? {}) };
  // This install's entry, or an earlier one (which ran `flagsweep gate` through the full CLI).
  const isGate = (entry: HookEntry) => entry.hooks?.some((h) => /flagsweep-gate|gate\/hook\.js/.test(h.command) || (/ gate( |$)/.test(h.command) && /flagsweep|cli\.js/.test(h.command))) ?? false;
  const existing = hooks.PreToolUse ?? [];
  const replaced = existing.some(isGate);
  hooks.PreToolUse = [...existing.filter((e) => !isGate(e)), { matcher: options.matcher, hooks: [{ type: 'command', command: gateCommand(options) }] }];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...settings, hooks }, null, 2) + '\n');
  return { file, replaced };
}
