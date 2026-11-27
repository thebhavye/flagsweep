// The gate for the official Flagsmith CLI. Coding agents now change flags
// with `flagsmith flag update …` in a shell. As a Claude Code PreToolUse hook
// on Bash, this reads the command before it runs, works out what Flagsmith
// would store (the CLI types values like the dashboard: 10 is an integer,
// 12.5 is text, unless --type says otherwise), and checks it against every
// read of the flag in the code, like the gate for Flagsmith's MCP server.

import { dashboardValue } from '../analyze/contract.js';
import type { FeatureStateValue } from '../flagsmith/types.js';
import type { OfficialCall } from './official.js';

export interface CliCall {
  /** The command as written, for messages. */
  text: string;
  feature: string;
  /** Environment API key or name, if the command or its prefix sets one. */
  environment?: string;
  enabled?: boolean;
  value?: { typed: string; type?: string };
  segment?: string;
  identifier?: string;
}

/** Split a shell command into words, honouring quotes; `;`, `&&`, `||`, `|` and newlines end a command. */
export function shellCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      word += command.slice(i + 1, end === -1 ? undefined : end);
      inWord = true;
      i = end === -1 ? command.length : end;
    } else if (c === '"') {
      let j = i + 1;
      while (j < command.length && command[j] !== '"') {
        if (command[j] === '\\' && j + 1 < command.length) j++;
        word += command[j];
        j++;
      }
      inWord = true;
      i = j;
    } else if (c === '\\' && i + 1 < command.length) {
      if (command[i + 1] === '\n') { i++; continue; } // line continuation
      word += command[++i];
      inWord = true;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endCommand();
    } else if ((c === '&' || c === '|') && command[i + 1] === c) {
      endCommand();
      i++;
    } else if (c === '|') {
      endCommand();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

const isFlagsmith = (word: string) => /(^|[\\/])flagsmith(\.exe|\.cmd)?$/i.test(word);

/** Every `flagsmith flag update|enable|disable` in a shell command, with the environment it targets. */
export function parseCliCalls(command: string, env: Record<string, string | undefined> = {}): CliCall[] {
  if (!/flagsmith/i.test(command) || !/\bflag\b/.test(command)) return [];
  const vars: Record<string, string | undefined> = { ...env };
  const resolve = (word: string) => word.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/gi, (_, name: string) => vars[name] ?? '');
  const calls: CliCall[] = [];
  for (const words of shellCommands(command)) {
    // `export NAME=value` and `NAME=value` set variables for what follows.
    let i = 0;
    if (words[0] === 'export') {
      for (const w of words.slice(1)) {
        const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/i.exec(w);
        if (m) vars[m[1]!] = resolve(m[2]!);
      }
      continue;
    }
    const local: Record<string, string> = {};
    while (i < words.length && /^[A-Z_][A-Z0-9_]*=/i.test(words[i]!)) {
      const [name, ...rest] = words[i]!.split('=');
      local[name!] = resolve(rest.join('='));
      i++;
    }
    if (i === words.length && Object.keys(local).length > 0) {
      Object.assign(vars, local); // a bare assignment
      continue;
    }
    const start = words.findIndex((w, k) => k >= i && isFlagsmith(w));
    if (start === -1) continue;
    const args = words.slice(start + 1).map(resolve);
    const verbAt = args.indexOf('flag');
    if (verbAt === -1 || !['update', 'enable', 'disable'].includes(args[verbAt + 1] ?? '')) continue;
    const verb = args[verbAt + 1]!;
    const call: CliCall = { text: words.slice(start).join(' '), feature: '' };
    const rest = args.slice(verbAt + 2);
    const option = (k: number) => {
      const a = rest[k]!;
      const eq = a.indexOf('=');
      return eq > 0 && a.startsWith('--') ? { name: a.slice(0, eq), value: a.slice(eq + 1), used: 1 } : { name: a, value: rest[k + 1], used: 2 };
    };
    for (let k = 0; k < rest.length;) {
      const a = rest[k]!;
      if (!a.startsWith('-')) {
        if (!call.feature) call.feature = a;
        k++;
        continue;
      }
      const o = option(k);
      switch (o.name) {
        case '--value': call.value = { typed: o.value ?? '', type: call.value?.type }; k += o.used; break;
        case '--type': call.value = { typed: call.value?.typed ?? '', type: o.value }; k += o.used; break;
        case '-e': case '--environment': call.environment = o.value; k += o.used; break;
        case '--segment': call.segment = o.value; k += o.used; break;
        case '-i': case '--identifier': call.identifier = o.value; k += o.used; break;
        case '--enable': call.enabled = true; k++; break;
        case '--disable': call.enabled = false; k++; break;
        case '--weight': case '--priority': case '--project': case '-p': case '--api-url': case '--jq': k += o.used; break;
        default: k++;
      }
    }
    if (verb === 'enable') call.enabled = true;
    if (verb === 'disable') call.enabled = false;
    call.environment ??= local.FLAGSMITH_ENVIRONMENT ?? vars.FLAGSMITH_ENVIRONMENT;
    if (call.feature) calls.push(call);
  }
  return calls;
}

/** What Flagsmith stores for `--value` (and `--type`). */
export function cliStoredValue(value: { typed: string; type?: string }): FeatureStateValue {
  switch (value.type) {
    case 'string': return value.typed;
    case 'integer': return /^-?\d+$/.test(value.typed) ? Number(value.typed) : value.typed;
    case 'boolean': return value.typed === 'true';
    default: return dashboardValue(value.typed);
  }
}

/** The gate's view of a CLI call, once the flag's id is known. */
export function officialCallFor(call: CliCall, featureId: number, segmentId?: number): OfficialCall {
  const out: OfficialCall = { operation: 'update_feature_state', featureId, environment: call.environment };
  if (call.enabled !== undefined) out.enabled = call.enabled;
  if (call.value) out.value = { stored: cliStoredValue(call.value), typed: call.value.typed };
  if (segmentId !== undefined) out.segmentId = segmentId;
  return out;
}

/** How to fix it with the CLI. */
export function cliFix(flag: string, values: FeatureStateValue[]): string {
  const arg = (v: FeatureStateValue) => (typeof v === 'string' ? `--value ${JSON.stringify(v)} --type string` : `--value ${String(v)}`);
  return `Values that work: ${values.map((v) => JSON.stringify(v)).join(' or ')}. For example: flagsmith flag update ${flag} ${arg(values[0]!)}`;
}
