import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { planClean } from '../src/clean/index.js';
import { scan } from '../src/scan/index.js';
import { restoreScripts, virtualText } from '../src/scan/sfc.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'flagsweep-sfc-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const VUE = `<template>
  <div v-if="flags.banner">Sale!</div>
  <button @click="buy">{{ label }}</button>
</template>

<script setup lang="ts">
import flagsmith from '@flagsmith/flagsmith';
import { BRIDGE_FLAG } from './flags';

const label = flagsmith.hasFeature('buy_now_copy') ? 'Buy now' : 'Checkout';
const fees = JSON.parse(flagsmith.getValue(BRIDGE_FLAG) as string);
</script>

<style scoped>
button { color: red; }
</style>
`;

describe('Vue and Svelte components', () => {
  it('reads <script> blocks with the component\'s own line numbers, resolving imported constants', () => {
    const root = project({
      'src/Checkout.vue': VUE,
      'src/flags.ts': "export const BRIDGE_FLAG = 'bridge-fees';\n",
      'src/Toggle.svelte': "<script>\n  import flagsmith from 'flagsmith';\n  const on = flagsmith.hasFeature('dark_mode');\n</script>\n\n{#if on}<p>dark</p>{/if}\n",
    });
    expect(scan(root).references.map((r) => `${r.file}:${r.line} ${r.language} ${r.flag}`)).toEqual([
      'src/Checkout.vue:10 typescript buy_now_copy',
      'src/Checkout.vue:11 typescript bridge-fees',
      'src/Toggle.svelte:3 javascript dark_mode',
    ]);
  });

  it('keeps every position, so a blanked component lines up with the real one', () => {
    const blanked = virtualText(VUE);
    expect(blanked.length).toBe(VUE.length);
    expect(blanked.split('\n').length).toBe(VUE.split('\n').length);
    expect(blanked).not.toContain('<template>');
    expect(blanked).toContain("const label = flagsmith.hasFeature('buy_now_copy')");
    expect(restoreScripts(VUE, blanked)).toBe(VUE);
  });

  it('cleans a flag from a component, leaving the template and styles exactly as they were', () => {
    const root = project({ 'src/Checkout.vue': VUE, 'src/flags.ts': "export const BRIDGE_FLAG = 'bridge-fees';\n" });
    const { changes, refusals } = planClean(root, 'buy_now_copy', { enabled: true, value: null });
    expect(refusals).toEqual([]);
    const after = changes[0]!.after;
    expect(after).toContain("const label = 'Buy now';");
    expect(after).not.toContain('buy_now_copy');
    expect(after.slice(0, after.indexOf('<script'))).toBe(VUE.slice(0, VUE.indexOf('<script')));
    expect(after.slice(after.indexOf('</script>'))).toBe(VUE.slice(VUE.indexOf('</script>')));
  });
});
