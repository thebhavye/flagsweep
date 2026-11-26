import { describe, expect, it } from 'vitest';
import { CONTRACT_END, CONTRACT_START, contractLines, dashboardValue, mergeDescription } from '../src/analyze/contract.js';
import { previewChange, type FlagState } from '../src/guard/preview.js';
import { SnapshotBuilder, ref } from './helpers.js';

const none = { wrappers: [], exposureHook: false };

describe('what the code needs from a flag, in words', () => {
  it('describes each read with what its provider accepts', () => {
    const lines = contractLines([
      ref('discount_percent', { file: 'pricing.py', line: 14, language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', runtime: 'python', fallback: 0 }),
      ref('discount_percent', { file: 'banner.tsx', line: 5, method: 'useNumberFlagValue', read: 'value_or_default', expects: 'number', runtime: 'web', fallback: 0, compared: [{ value: 0, semantics: 'strict', line: 6 }] }),
      ref('discount_percent', { file: 'api.ts', line: 9, method: 'getNumberValue', read: 'value_or_default', expects: 'number', runtime: 'node', fallback: 0 }),
    ], none);
    expect(lines).toEqual([
      '• pricing.py:14 get_integer_value(), default 0: needs a whole number. A decimal like 12.5, or anything else, is stored as text, and this read then returns 0. Off → 0.',
      '• banner.tsx:5 useNumberFlagValue(), default 0: needs a number, or text that is exactly a number; anything else returns 0. Returns the value even when the flag is off.',
      '• api.ts:9 getNumberValue(), default 0: needs a number. Text is read with parseFloat, so "1,000" becomes 1 and "10%" becomes 10. Off → 0.',
      // The banner's check against its own default (0) isn't listed.
    ]);
  });

  it('warns that a float read can never work, and lists checked values and experiment reads', () => {
    const lines = contractLines([
      ref('rate', { file: 'a.py', line: 1, language: 'python', method: 'get_float_value', read: 'value_or_default', expects: 'float', runtime: 'python', fallback: 0 }),
      ref('tier', { file: 'b.py', line: 2, language: 'python', read: 'value', method: 'get_feature_value', compared: [{ value: 'express', semantics: 'python', line: 3 }] }),
      ref('button', { file: 'c.tsx', line: 4, method: 'useExperiment', read: 'flag' }),
    ], none);
    expect(lines[0]).toMatch(/can never read a Flagsmith value: Flagsmith has no decimal type/);
    expect(lines).toContain('Values the code checks for: "express" (b.py:3). Any other value takes the code\'s "otherwise" branch.');
    expect(lines.at(-1)).toBe("Experiments count users shown the variant at c.tsx:4; other reads aren't counted.");
  });
});

describe('the description in Flagsmith', () => {
  it('adds the notes under what people wrote, replaces them on the next run, and never touches the rest', () => {
    const first = mergeDescription('Discount shown at checkout.\nOwner: growth team', ['• a.py:1 x(): one']);
    expect(first).toBe(`Discount shown at checkout.\nOwner: growth team\n\n${CONTRACT_START}\n• a.py:1 x(): one\n${CONTRACT_END}`);
    const second = mergeDescription(first, ['• a.py:2 x(): two']);
    expect(second).toBe(`Discount shown at checkout.\nOwner: growth team\n\n${CONTRACT_START}\n• a.py:2 x(): two\n${CONTRACT_END}`);
    expect(mergeDescription(second, ['• a.py:2 x(): two'])).toBe(second); // unchanged: no update needed
  });

  it('removes the notes when the code stops reading the flag, and handles an empty description', () => {
    const withNotes = mergeDescription('Mine.', ['• a'])
    expect(mergeDescription(withNotes, [])).toBe('Mine.');
    expect(mergeDescription(null, ['• a'])).toBe(`${CONTRACT_START}\n• a\n${CONTRACT_END}`);
    expect(mergeDescription(null, [])).toBe('');
  });
});

describe('what the dashboard stores for what you type', () => {
  it('follows the dashboard: whole numbers become numbers, true/false booleans, everything else text', () => {
    expect(dashboardValue('25')).toBe(25);
    expect(dashboardValue('-3')).toBe(-3);
    expect(dashboardValue('12.5')).toBe('12.5');
    expect(dashboardValue('025')).toBe('025'); // a leading zero stays text
    expect(dashboardValue('1,000')).toBe('1,000');
    expect(dashboardValue('true')).toBe(true);
    expect(dashboardValue('True')).toBe('True');
    expect(dashboardValue('99999999999999999999')).toBe('99999999999999999999');
  });
});

describe('checking a value before saving it', () => {
  const flag = (): FlagState => {
    const b = new SnapshotBuilder();
    const f = b.feature('discount_percent');
    b.everywhere(f, { value: 10 });
    return { project: b.build().project, environments: b.environments, feature: f, states: b.states };
  };
  const reads = [
    ref('discount_percent', { file: 'pricing.py', line: 14, language: 'python', method: 'get_integer_value', read: 'value_or_default', expects: 'integer', runtime: 'python', fallback: 0 }),
    ref('discount_percent', { file: 'banner.tsx', line: 5, method: 'useNumberFlagValue', read: 'value_or_default', expects: 'number', runtime: 'web', fallback: 0 }),
  ];

  it('reports what a value would break, without changing anything', () => {
    const state = flag();
    const verdict = previewChange(reads, state, { environment: state.environments[1]!, enabled: true, value: dashboardValue('12.5') });
    expect(verdict.introduced.map((m) => `${m.kind} ${m.file}`)).toEqual(['type pricing.py', 'disagreement banner.tsx']);
    expect(verdict.from).toEqual({ enabled: true, value: 10 });
    // The fetched state is left as it was.
    expect(state.states.get(2)![0]!.feature_state_value).toBe(10);
  });

  it('passes a value every reader accepts', () => {
    const state = flag();
    expect(previewChange(reads, state, { environment: state.environments[1]!, enabled: true, value: dashboardValue('15') }).introduced).toEqual([]);
  });
});
