import { describe, expect, it } from 'vitest';
import { wrapLine } from '../src/report/wrap.js';

describe('wrapping terminal output', () => {
  it('breaks between words and keeps the indent after a marker', () => {
    const line = '  ✗ pricing/pricing.py:14  get_integer_value() asks for an integer, but Flagsmith serves the string "12.5".';
    const lines = wrapLine(line, 60).split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l.length <= 60)).toBe(true);
    expect(lines.slice(1).every((l) => l.startsWith('    ') && !l.startsWith('     '))).toBe(true);
    expect(lines.join(' ').replace(/\s+/g, ' ')).toBe(line.replace(/\s+/g, ' '));
  });

  it('counts colour codes as zero width, and leaves short lines and tables alone', () => {
    const red = `\x1b[31m${'word '.repeat(10).trim()}\x1b[39m`;
    expect(wrapLine(red, 60)).toBe(red);
    const table = `| ${'x'.repeat(100)} |`;
    expect(wrapLine(table, 60)).toBe(table);
  });
});
