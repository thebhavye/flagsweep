// A pull request reviewer that finds risky changes shipping without a flag,
// and writes the flagged version: the new code behind a new flag, the code it
// replaces as the fallback. Merged that way, the change can go out to 5% of
// users and be turned off in seconds, instead of reverted and redeployed.
//
// Works on JavaScript/TypeScript and Python functions. A change is "risky"
// when it touches money, sign-in, data deletion or outside services, or is
// large; it is "gated" when the changed lines sit inside an `if` on a flag
// read (or a `flag && …` / `flag ? … : …`).

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { FlagReference } from '../scan/types.js';

// ---- the diff ------------------------------------------------------------------

export interface ChangedFile {
  /** Relative to the root, forward slashes. */
  file: string;
  /** Lines added or changed in the new version (1-based). */
  changed: Set<number>;
  /** The file at the base; undefined for a new file. */
  before?: string;
  after: string;
}

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });

/** Files changed between `base` (where this branch left it) and the working tree, with the changed lines. */
export function changedFiles(root: string, base: string): ChangedFile[] {
  const mergeBase = git(root, ['merge-base', base, 'HEAD']).trim();
  const diff = git(root, ['diff', '--relative', '--no-color', '--unified=0', '--no-ext-diff', mergeBase, '--', '.']);
  const files: ChangedFile[] = [];
  let current: ChangedFile | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        current = undefined;
        continue;
      }
      const file = target.replace(/^b\//, '');
      if (!/\.(m?[jt]sx?|cjs|py)$/.test(file)) {
        current = undefined;
        continue;
      }
      let before: string | undefined;
      try {
        before = git(root, ['show', `${mergeBase}:./${file}`]);
      } catch {
        before = undefined; // a new file
      }
      let after: string;
      try {
        after = readFileSync(path.join(root, file), 'utf8');
      } catch {
        current = undefined;
        continue;
      }
      current = { file, changed: new Set(), before, after };
      files.push(current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      // A pure deletion marks the line it happened at.
      if (count === 0) current.changed.add(Math.max(1, start));
      for (let i = 0; i < count; i++) current.changed.add(start + i);
    }
  }
  return files.filter((f) => f.changed.size > 0);
}

// ---- functions -------------------------------------------------------------------

export interface FunctionSpan {
  name: string;
  /** Lines of the whole function, 1-based, inclusive. */
  start: number;
  end: number;
  /** The body's inside: between the braces, or the indented block after `def …:`. */
  body: string;
  /** Character offsets of `body` in the file, to replace it. */
  bodyStart: number;
  bodyEnd: number;
  /** Indentation of the body's statements. */
  indent: string;
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

export function jsFunctions(file: string, text: string): FunctionSpan[] {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.ts$/.test(file) ? ts.ScriptKind.TS : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const out: FunctionSpan[] = [];
  const add = (name: string, node: ts.Node, body: ts.Node | undefined) => {
    if (!body || !ts.isBlock(body) || body.statements.length === 0) return;
    const open = body.getStart(source) + 1;
    const close = body.getEnd() - 1;
    const first = body.statements[0]!;
    const lineStart = text.lastIndexOf('\n', first.getStart(source)) + 1;
    out.push({
      name,
      start: lineOf(text, node.getStart(source)),
      end: lineOf(text, node.getEnd()),
      body: text.slice(open, close),
      bodyStart: open,
      bodyEnd: close,
      indent: /^[ \t]*/.exec(text.slice(lineStart, first.getStart(source)))![0],
    });
  };
  const visit = (node: ts.Node, owner?: string) => {
    if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, node, node.body);
    else if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) add(owner ? `${owner}.${node.name.text}` : node.name.text, node, node.body);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      add(node.name.text, node, node.initializer.body);
    }
    const nextOwner = ts.isClassDeclaration(node) && node.name ? node.name.text : owner;
    ts.forEachChild(node, (child) => visit(child, nextOwner));
  };
  visit(source);
  return out;
}

export function pyFunctions(text: string): FunctionSpan[] {
  const lines = text.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const out: FunctionSpan[] = [];
  const owners: { indent: number; name: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const indentOf = (l: string) => l.length - l.trimStart().length;
    const klass = /^(\s*)class\s+(\w+)/.exec(lines[i]!);
    if (klass) {
      owners.push({ indent: klass[1]!.length, name: klass[2]! });
      continue;
    }
    const def = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(lines[i]!);
    if (!def) continue;
    const indent = def[1]!.length;
    while (owners.length > 0 && owners[owners.length - 1]!.indent >= indent) owners.pop();
    // The signature ends on the first line closing it with ":".
    let sig = i;
    while (sig < lines.length && !/\)\s*(->\s*[^:]+)?:\s*(#.*)?$/.test(lines[sig]!)) sig++;
    let end = sig;
    for (let j = sig + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === '') continue;
      if (indentOf(lines[j]!) <= indent) break;
      end = j;
    }
    if (end === sig) continue;
    const bodyStart = offsets[sig + 1]!;
    const bodyEnd = offsets[end]! + lines[end]!.replace(/\r$/, '').length; // a CRLF line's \r stays in the file
    const owner = owners.length > 0 && owners[owners.length - 1]!.indent < indent ? `${owners[owners.length - 1]!.name}.` : '';
    out.push({
      name: owner + def[2]!,
      start: i + 1,
      end: end + 1,
      body: text.slice(bodyStart, bodyEnd),
      bodyStart,
      bodyEnd,
      // Leading spaces and tabs only: `.` stops at a CR, so a CRLF line would otherwise come back whole.
      indent: /^[ \t]*/.exec(lines[sig + 1]!)![0] || ' '.repeat(indent + 4),
    });
  }
  return out;
}

const functionsOf = (file: string, text: string) => (file.endsWith('.py') ? pyFunctions(text) : jsFunctions(file, text));

// ---- gated? ------------------------------------------------------------------------

/** Line ranges that only run depending on a flag read: the branches of an `if`, `?:` or `&&` whose condition reads a flag. */
export function gatedRanges(file: string, text: string, refs: FlagReference[]): [number, number][] {
  const refLines = new Set(refs.filter((r) => r.file === file).map((r) => r.line));
  if (refLines.size === 0) return [];
  const ranges: [number, number][] = [];
  if (file.endsWith('.py')) {
    const lines = text.split('\n');
    for (const line of refLines) {
      const source = lines[line - 1] ?? '';
      if (!/^\s*(if|elif)\b/.test(source)) continue;
      const indent = source.length - source.trimStart().length;
      let end = line;
      for (let j = line; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() === '') continue;
        const i = l.length - l.trimStart().length;
        if (i < indent || (i === indent && !/^\s*(else|elif)\b/.test(l))) break;
        end = j + 1;
      }
      ranges.push([line, end]);
    }
    return ranges;
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : undefined);
  const span = (node: ts.Node): [number, number] => [lineOf(text, node.getStart(source)), lineOf(text, node.getEnd())];
  const readsFlag = (node: ts.Node) => {
    const [a, b] = span(node);
    for (const l of refLines) if (l >= a && l <= b) return true;
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node) && readsFlag(node.expression)) {
      ranges.push(span(node.thenStatement));
      if (node.elseStatement) ranges.push(span(node.elseStatement));
    } else if (ts.isConditionalExpression(node) && readsFlag(node.condition)) {
      ranges.push(span(node.whenTrue), span(node.whenFalse));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && readsFlag(node.left)) {
      ranges.push(span(node.right));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ranges;
}

// ---- risk ----------------------------------------------------------------------------

const RISKS: [string, RegExp][] = [
  ['money', /\b\w*(price|pricing|payment|charge|refund|invoice|billing|checkout|discount|tax|coupon|subscription|amount|total)\w*\b/i],
  ['sign-in and permissions', /\b\w*(auth|login|logout|password|token|session|permission|role|admin|oauth|jwt|credential)\w*\b/i],
  ['deleting data', /\b\w*(delete|drop|truncate|destroy|purge|remove_all|wipe)\w*\b/i],
  ['outside services', /\b(fetch|axios|requests\.(get|post|put|delete)|http\.request|webhook|send_?email|send_?sms|stripe|paypal)\b/i],
];
const LARGE = 15;

export function riskOf(file: string, name: string, changedText: string, changedCount: number): string[] {
  const reasons: string[] = [];
  for (const [label, pattern] of RISKS) {
    const hits = new Set<string>();
    // The function and the lines changed, not the file's path: an edit to greet() in checkout.ts touches no money.
    for (const text of [name, changedText]) {
      for (const m of text.matchAll(new RegExp(pattern.source, 'gi'))) hits.add(m[0].toLowerCase());
    }
    if (hits.size > 0) reasons.push(`touches ${label} (${[...hits].slice(0, 3).join(', ')})`);
  }
  if (changedCount >= LARGE) reasons.push(`a large change (${changedCount} lines)`);
  return reasons;
}

// ---- the suggestion ----------------------------------------------------------------------

/** A flag name for the change: file and function, snake case. */
export function flagNameFor(file: string, name: string): string {
  const stem = path.basename(file).replace(/\.[^.]+$/, '');
  const fn = name.split('.').pop()!;
  const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase().replace(/^_+|_+$/g, '');
  const parts = snake(stem) === snake(fn) ? [snake(fn)] : [snake(stem), snake(fn)];
  return `${parts.join('_')}_v2`.slice(0, 48);
}

/** How this file (or this code base) asks whether a flag is on, for a new flag. */
export function flagCheck(file: string, flag: string, refs: FlagReference[]): string {
  const python = file.endsWith('.py');
  const candidates = [...refs.filter((r) => r.file === file), ...refs.filter((r) => r.file !== file && r.file.endsWith('.py') === python)];
  // The receiver: a name, then `.name` or `.name()` parts (`flagsmith`, `api.get_client()`), never the `(` of an `if (`.
  const receiver = String.raw`([A-Za-z_$][\w$]*(?:\(\))?(?:\.[A-Za-z_$][\w$]*(?:\(\))?)*)`;
  for (const ref of candidates) {
    const snippet = ref.snippet;
    const enabled = new RegExp(`${receiver}\\.(hasFeature|isFeatureEnabled|is_feature_enabled)\\(`).exec(snippet);
    if (enabled) return `${enabled[1]}.${enabled[2]}(${python ? `"${flag}"` : `'${flag}'`})`;
    const typed = new RegExp(`${receiver}\\.(get_\\w+_value|get\\w+Value)\\(\\s*['"][^'"]+['"]\\s*,\\s*[^,)]+(?:,\\s*([^)]+))?\\)`).exec(snippet);
    if (typed) {
      const method = python ? 'get_boolean_value' : 'getBooleanValue';
      const extra = typed[3] ? `, ${typed[3].trim()}` : '';
      return `${typed[1]}.${method}(${python ? `"${flag}", False` : `'${flag}', false`}${extra})`;
    }
  }
  return python ? `flagsmith.get_environment_flags().is_feature_enabled("${flag}")` : `flagsmith.hasFeature('${flag}')`;
}

function reindent(body: string, from: string, to: string): string {
  return body
    .replace(/^\n+|\s+$/g, '')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .map((line) => (line.trim() === '' ? '' : to + (line.startsWith(from) ? line.slice(from.length) : line.trimStart())))
    .join('\n');
}

/** A function body's top-level statements, each with its own text (comments and blank lines included). */
export function statements(file: string, body: string): string[] {
  const text = body.replace(/\r/g, '');
  if (file.endsWith('.py')) {
    const lines = text.split('\n');
    const first = lines.find((l) => l.trim() !== '');
    if (!first) return [];
    const indent = /^[ \t]*/.exec(first)![0].length;
    const out: string[][] = [];
    let depth = 0;
    for (const line of lines) {
      const own = /^[ \t]*/.exec(line)![0].length;
      const continues = /^\s*(else|elif|except|finally)\b/.test(line);
      const starts = depth === 0 && line.trim() !== '' && own === indent && !continues;
      if (starts || out.length === 0) out.push([]);
      out[out.length - 1]!.push(line);
      for (const ch of line.replace(/#.*$/, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')) {
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      }
    }
    return out.map((s) => s.join('\n'));
  }
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const head = 'async function __f() {';
  const source = ts.createSourceFile('body.tsx', `${head}${text}}`, ts.ScriptTarget.Latest, true, kind);
  const fn = source.statements[0];
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) return [text];
  const full = source.getFullText();
  return fn.body.statements.map((s, i, all) => full.slice(s.getFullStart(), i === all.length - 1 ? fn.body!.statements.end : all[i + 1]!.getFullStart()));
}

/**
 * The function body with the new version behind the flag and the old one as
 * the fallback. Statements the two versions open with in common (setting up
 * a client, reading a context) stay above the check, which may need them.
 */
export function wrappedBody(file: string, before: FunctionSpan, after: FunctionSpan, check: string): string {
  const python = file.endsWith('.py');
  const indent = after.indent;
  const inner = indent + (python ? '    ' : '  ');
  const old = statements(file, before.body);
  const now = statements(file, after.body);
  let shared = 0;
  while (shared < Math.min(old.length, now.length) - 1 && old[shared]!.trim() === now[shared]!.trim()) shared++;
  const prefix = now.slice(0, shared).join(python ? '\n' : '');
  const lead = prefix.trim() === '' ? '' : reindent(prefix, after.indent, indent) + '\n';
  const newer = reindent(now.slice(shared).join(python ? '\n' : ''), after.indent, inner);
  const older = reindent(old.slice(shared).join(python ? '\n' : ''), before.indent, inner);
  if (python) return `${lead}${indent}if ${check}:\n${newer}\n${indent}else:\n${older}`;
  const closing = indent.length >= 2 ? indent.slice(0, -2) : '';
  return `\n${lead}${indent}if (${check}) {\n${newer}\n${indent}} else {\n${older}\n${indent}}\n${closing}`;
}

// ---- the review --------------------------------------------------------------------------

export interface Finding {
  file: string;
  function: string;
  lines: [number, number];
  changedLines: number;
  risks: string[];
  /** Behind a flag already. */
  gated: boolean;
  /** For a risky change that isn't gated: the flag to add and the function body that uses it. */
  suggestion?: { flag: string; body: string; bodyStart: number; bodyEnd: number };
  /** Why there is no suggestion, when there isn't one. */
  note?: string;
}

export function reviewChanges(files: ChangedFile[], refs: FlagReference[]): Finding[] {
  const findings: Finding[] = [];
  for (const changed of files) {
    const afterFns = functionsOf(changed.file, changed.after);
    const beforeFns = changed.before === undefined ? [] : functionsOf(changed.file, changed.before);
    const gates = gatedRanges(changed.file, changed.after, refs);
    const afterLines = changed.after.split('\n');
    // Innermost function per changed line.
    const byFunction = new Map<FunctionSpan, number[]>();
    for (const line of changed.changed) {
      const fn = afterFns.filter((f) => line >= f.start && line <= f.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
      if (!fn) continue;
      byFunction.set(fn, [...(byFunction.get(fn) ?? []), line]);
    }
    for (const [fn, lines] of byFunction) {
      const changedText = lines.map((l) => afterLines[l - 1] ?? '').join('\n');
      const risks = riskOf(changed.file, fn.name, changedText, lines.length);
      if (risks.length === 0) continue;
      const gated = lines.every((l) => gates.some(([a, b]) => l >= a && l <= b));
      const finding: Finding = { file: changed.file, function: fn.name, lines: [fn.start, fn.end], changedLines: lines.length, risks, gated };
      if (!gated) {
        const before = beforeFns.find((f) => f.name === fn.name);
        if (!before) {
          finding.note = changed.before === undefined
            ? 'New file: put the call to it behind a flag where it is used.'
            : 'New function: put the call to it behind a flag where it is used.';
        } else if (before.body.trim() === fn.body.trim()) {
          finding.note = 'Only the signature changed: nothing to put behind a flag inside it.';
        } else {
          const flag = flagNameFor(changed.file, fn.name);
          finding.suggestion = { flag, body: wrappedBody(changed.file, before, fn, flagCheck(changed.file, flag, refs)), bodyStart: fn.bodyStart, bodyEnd: fn.bodyEnd };
        }
      }
      findings.push(finding);
    }
  }
  return findings.sort((a, b) => Number(a.gated) - Number(b.gated) || a.file.localeCompare(b.file) || a.lines[0] - b.lines[0]);
}

/** Apply the suggestions to the files on disk (one file's suggestions from the end, so offsets stay valid). */
export function applySuggestions(root: string, findings: Finding[], files: ChangedFile[]): string[] {
  const written: string[] = [];
  for (const changed of files) {
    const mine = findings.filter((f) => f.file === changed.file && f.suggestion).sort((a, b) => b.suggestion!.bodyStart - a.suggestion!.bodyStart);
    if (mine.length === 0) continue;
    let text = changed.after;
    // Keep the file's own line endings.
    const eol = changed.after.includes('\r\n') ? '\r\n' : '\n';
    for (const f of mine) text = text.slice(0, f.suggestion!.bodyStart) + f.suggestion!.body.replace(/\r?\n/g, eol) + text.slice(f.suggestion!.bodyEnd);
    if (readFileSync(path.join(root, changed.file), 'utf8') !== changed.after) throw new Error(`${changed.file} changed during the review; nothing written.`);
    writeFileSync(path.join(root, changed.file), text);
    written.push(changed.file);
  }
  return written;
}

export function renderReview(findings: Finding[], options: { markdown?: boolean } = {}): string {
  const risky = findings.filter((f) => !f.gated);
  const md = options.markdown;
  const lines: string[] = [];
  if (findings.length === 0) return md ? '### Flagsweep review\n\nNo risky changes in this branch.' : 'No risky changes in this branch.';
  lines.push(md ? `### Flagsweep review: ${risky.length === 0 ? 'every risky change is behind a flag' : `${risky.length} risky change${risky.length === 1 ? '' : 's'} not behind a flag`}` : `${risky.length} risky change(s) not behind a flag, ${findings.length - risky.length} behind one.`);
  for (const f of risky) {
    lines.push('', md ? `**\`${f.file}\` · \`${f.function}()\`** (lines ${f.lines[0]}–${f.lines[1]}): ${f.risks.join('; ')}` : `✗ ${f.file}:${f.lines[0]} ${f.function}(): ${f.risks.join('; ')}`);
    if (f.suggestion) {
      lines.push(md
        ? `If this is wrong in production, the only way back is a revert and a redeploy. Behind a flag, it can go to a few users first and be turned off in seconds. The function body, with your new code behind \`${f.suggestion.flag}\` and the old code as the fallback:`
        : `  Put it behind "${f.suggestion.flag}" (new code when on, the old code otherwise). \`flagsweep review --write\` makes the change.`);
      if (md) lines.push('', '```' + (f.file.endsWith('.py') ? 'python' : 'ts'), f.suggestion.body.replace(/^\n+|\s+$/g, ''), '```');
      lines.push(md
        ? `Then ship it gradually: \`flagsweep rollout ${f.suggestion.flag} 5 --env Production\` (creates the flag, off for everyone else).`
        : `  Then: flagsweep rollout ${f.suggestion.flag} 5 --env Production`);
    } else if (f.note) {
      lines.push(md ? f.note : `  ${f.note}`);
    }
  }
  const gated = findings.filter((f) => f.gated);
  if (gated.length > 0) {
    lines.push('', md ? 'Behind a flag already:' : 'Behind a flag already:');
    for (const f of gated) lines.push(md ? `- \`${f.file}\` · \`${f.function}()\`: ${f.risks.join('; ')}` : `  ✓ ${f.file}:${f.lines[0]} ${f.function}()`);
  }
  return lines.join('\n');
}
