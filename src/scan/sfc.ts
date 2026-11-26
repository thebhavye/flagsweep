// Single-file components: Vue (.vue) and Svelte (.svelte).
//
// Flag reads live in their <script> blocks. TypeScript sees a "virtual" file:
// the component with everything outside its <script> blocks replaced by
// spaces, newlines kept. Every character keeps its position, so line numbers
// in reports are the component's own, and the codemod's edits land where
// they would in the real file.
//
// Expressions in the template (`v-if="flags.x"`, `{#if $flag}`) aren't read;
// only <script> and <script setup> blocks are.

import path from 'node:path';
import ts from 'typescript';

export const SFC_EXTENSIONS = ['.vue', '.svelte'];

export function isSfc(file: string): boolean {
  return SFC_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

interface Block {
  /** The opening tag, `<script setup lang="ts">`. */
  openStart: number;
  openEnd: number;
  /** The closing tag, `</script>`. */
  closeStart: number;
  closeEnd: number;
  lang?: string;
}

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

function blocks(text: string): Block[] {
  const out: Block[] = [];
  for (const match of text.matchAll(SCRIPT)) {
    const start = match.index!;
    const openEnd = start + match[0].indexOf('>') + 1;
    const closeStart = start + match[0].lastIndexOf('</');
    const lang = /\blang\s*=\s*["']?(\w+)/i.exec(match[1] ?? '')?.[1]?.toLowerCase();
    out.push({ openStart: start, openEnd, closeStart, closeEnd: start + match[0].length, lang });
  }
  return out;
}

/** TypeScript or TSX, from the script blocks' `lang`. */
export function sfcScriptKind(text: string): ts.ScriptKind {
  return blocks(text).some((b) => b.lang === 'tsx' || b.lang === 'jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** Whether a component's scripts are TypeScript, for reporting the language. */
export function sfcIsTypeScript(text: string): boolean {
  return blocks(text).some((b) => b.lang === 'ts' || b.lang === 'tsx');
}

/** The name TypeScript knows a component by: the real path plus .ts or .tsx. */
export function virtualName(absolute: string, text?: string): string {
  return `${absolute}${text !== undefined && sfcScriptKind(text) === ts.ScriptKind.TSX ? '.tsx' : '.ts'}`;
}

/** The real path behind a virtual name, or the name itself. */
export function realName(fileName: string): string {
  const match = /^(.*\.(?:vue|svelte))\.tsx?$/i.exec(fileName);
  return match ? match[1]! : fileName;
}

const begin = (i: number) => `/*FS${i}<*/`;
const end = (i: number) => `/*FS${i}>*/`;

/**
 * Everything outside the script blocks as spaces, newlines kept. A marker
 * comment is put inside each tag's blanked space (where it fits), so the
 * blocks can be found again after the codemod rewrites them.
 */
export function virtualText(text: string): string {
  // By UTF-16 unit, like TypeScript's positions: a character outside the BMP keeps its two slots.
  const chars: string[] = text.split('').map((c) => (c === '\n' || c === '\r' ? c : ' '));
  const keep = (from: number, to: number) => {
    for (let i = from; i < to; i++) chars[i] = text[i]!;
  };
  const put = (at: number, room: number, marker: string) => {
    if (marker.length > room) return;
    for (let i = 0; i < marker.length; i++) chars[at + i] = marker[i]!;
  };
  blocks(text).forEach((block, i) => {
    keep(block.openEnd, block.closeStart);
    put(block.openStart, block.openEnd - block.openStart, begin(i));
    put(block.closeStart, block.closeEnd - block.closeStart, end(i));
  });
  return chars.join('');
}

/**
 * The component with its script blocks replaced by the rewritten ones, or
 * undefined when the rewritten blocks can't be found exactly (the caller then
 * refuses rather than guess).
 */
export function restoreScripts(original: string, rewrittenVirtual: string): string | undefined {
  const found = blocks(original);
  let out = '';
  let cursor = 0;
  for (let i = 0; i < found.length; i++) {
    const block = found[i]!;
    const from = rewrittenVirtual.indexOf(begin(i));
    const to = rewrittenVirtual.indexOf(end(i));
    if (from === -1 || to === -1 || to < from) return undefined;
    // The marker sits in the blanked opening tag; the script starts after the tag's width.
    const contentStart = from + (block.openEnd - block.openStart);
    if (contentStart > to) return undefined;
    out += original.slice(cursor, block.openEnd) + rewrittenVirtual.slice(contentStart, to);
    cursor = block.closeStart;
  }
  return out + original.slice(cursor);
}
