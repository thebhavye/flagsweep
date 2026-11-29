#!/usr/bin/env node
// The gate's hook entry: Claude Code runs it before every matching tool call,
// including every shell command, so it decides in milliseconds whether the
// call is a flag change at all, and only then loads the full checker.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATED_OPERATIONS } from './operations.js';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const input = Buffer.concat(chunks);
let event: { tool_name?: string; tool_input?: { command?: unknown } };
try {
  event = JSON.parse(input.toString('utf8') || '{}');
} catch {
  process.exit(0);
}

const tool = event.tool_name ?? '';
const relevant = tool === 'Bash' || tool === 'PowerShell'
  ? /flagsmith/i.test(String(event.tool_input?.command ?? '')) && /\bflag\b/.test(String(event.tool_input?.command ?? ''))
  : GATED_OPERATIONS.some((op) => tool === op || tool.endsWith(`__${op}`));
if (!relevant) process.exit(0);

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
const result = spawnSync(process.execPath, [cli, 'gate', ...process.argv.slice(2)], { input, stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(result.status ?? 0);
