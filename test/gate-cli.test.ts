import { describe, expect, it } from 'vitest';
import { cliFix, cliStoredValue, officialCallFor, parseCliCalls, shellCommands } from '../src/gate/cli.js';

describe('reading Flagsmith CLI commands', () => {
  it('splits a shell command on ; && || | and newlines, keeping quoted text together', () => {
    expect(shellCommands(`export A=1; flagsmith flag update x --value "a b" && echo 'done ; ok' | cat\nls`)).toEqual([
      ['export', 'A=1'], ['flagsmith', 'flag', 'update', 'x', '--value', 'a b'], ['echo', 'done ; ok'], ['cat'], ['ls'],
    ]);
  });

  it('finds flag changes, with the environment from -e, an export earlier in the command, a prefix, or the hook environment', () => {
    expect(parseCliCalls('export FLAGSMITH_ENVIRONMENT=prod-key; flagsmith flag update discount_percent --value 12.5 --yes')).toMatchObject([
      { feature: 'discount_percent', environment: 'prod-key', value: { typed: '12.5' } },
    ]);
    expect(parseCliCalls('E=dev-key; flagsmith flag update f -e "$E" --value=10 --type string')).toMatchObject([{ feature: 'f', environment: 'dev-key', value: { typed: '10', type: 'string' } }]);
    expect(parseCliCalls('FLAGSMITH_ENVIRONMENT=k /usr/local/bin/flagsmith flag disable f')).toMatchObject([{ feature: 'f', environment: 'k', enabled: false }]);
    expect(parseCliCalls('flagsmith flag enable f --segment beta', { FLAGSMITH_ENVIRONMENT: 'from-hook' })).toMatchObject([{ feature: 'f', environment: 'from-hook', enabled: true, segment: 'beta' }]);
  });

  it('ignores reads and everything else', () => {
    expect(parseCliCalls('flagsmith flag get f --jq .value; flagsmith flag list; git status')).toEqual([]);
    expect(parseCliCalls('echo "flagsmith flag update f --value 1"')).toEqual([]);
  });

  it('stores values the way the CLI does: whole numbers as integers, true/false as booleans, the rest as text, unless --type says', () => {
    expect(cliStoredValue({ typed: '12.5' })).toBe('12.5');
    expect(cliStoredValue({ typed: '10' })).toBe(10);
    expect(cliStoredValue({ typed: '10', type: 'string' })).toBe('10');
    expect(cliStoredValue({ typed: 'true' })).toBe(true);
    expect(cliStoredValue({ typed: '7', type: 'integer' })).toBe(7);
  });

  it("hands the gate the change, and words the fix as a CLI command", () => {
    const [call] = parseCliCalls('flagsmith flag update discount_percent --value 12.5 -e prod');
    expect(officialCallFor(call!, 11)).toEqual({ operation: 'update_feature_state', featureId: 11, environment: 'prod', value: { stored: '12.5', typed: '12.5' } });
    expect(cliFix('discount_percent', [12, 13])).toBe('Values that work: 12 or 13. For example: flagsmith flag update discount_percent --value 12');
    expect(cliFix('tier', ['express'])).toBe('Values that work: "express". For example: flagsmith flag update tier --value "express" --type string');
  });
});
