# Fixes for Flagsmith's OpenFeature providers

Building Flagsweep, we read the source of all three official Flagsmith
OpenFeature providers and measured them against a self-hosted Flagsmith: one
flag set to each value in turn, read through every provider
([../../test/fixtures/flagsmith/sdk-matrix.json](../../test/fixtures/flagsmith/sdk-matrix.json)).

| Flagsmith value | Node `getNumberValue` | Web `getNumberValue` | Python `get_integer_value` | Python `get_float_value` |
|---|---|---|---|---|
| on, `10` | 10 | 10 | 10 | **0** |
| on, `"12.5"` | 12.5 | 12.5 | **0** | **0** |
| on, `"1,000"` | **1** | 0 | 0 | 0 |
| on, `"10%"` | **10** | 0 | 0 | 0 |
| off, `10` | 0 | **10** | 0 | 0 |

0 is the caller's default. The same value gives different answers depending on
the language reading it, and nothing is logged.

Two of these are bugs with a clear fix, prepared here as patches with tests.
The third is a behaviour difference, written up as an issue.

**Status:** not submitted. Both patches pass their repository's full test
suite, and the new tests fail without the fix:

| Patch | Full suite with the fix | New tests without the fix |
|---|---|---|
| Python float | 88 passed | 7 of the float cases fail |
| Node number | 42 passed | 3 fail (`"1,000"`, `"10%"`, `"12px"`) |

---

## 1. Python: `get_float_value()` can never return a Flagsmith value

Repository: `Flagsmith/flagsmith-openfeature-provider-python`, at `2e3c491`.
Patch: [python-provider-float.patch](python-provider-float.patch).

Flagsmith stores feature state values as strings, integers or booleans. It has
no float type: a decimal typed in the dashboard (`0.15`) is stored as the
string `"0.15"` (the dashboard's `Utils.getTypedValue` only turns whole numbers
into numbers), and a whole number as an integer. The provider resolves a float
with `isinstance(flag.value, float)`, which none of those are. So
`resolve_float_details` always raises `TypeMismatchError`, and OpenFeature
returns the caller's default.

Reproduced on self-hosted Flagsmith with `openfeature-provider-flagsmith`
1.0.0:

```
discount_rate = 0.15 in the dashboard
get_float_details("discount_rate", 0.0)
  -> 0.0 (ERROR, TYPE_MISMATCH: Value for flag 'discount_rate' is not of type 'FLOAT')
```

**The fix:** for float reads, accept an integer, and a string holding a plain
decimal number (`"0.15"`, `"-0.5"`, `"1e3"`, surrounding spaces allowed).
Booleans, `"nan"`, `"inf"`, `"1,000"`, `"10%"` and empty strings are still a
type mismatch. Other types are unchanged.

New tests: `test_resolve_float_details_reads_flagsmith_numbers` (8 cases) and
`test_resolve_float_details_when_value_is_not_a_number` (8 cases). The existing
`test_resolve_float_details_when_type_mismatch` (value `"foo"`) still holds.

---

## 2. Node: `getNumberValue()` reads `"1,000"` as 1

Repository: `open-feature/js-sdk-contrib`, `libs/providers/flagsmith`, at
`3c725c1`. Patch: [node-provider-number.patch](node-provider-number.patch).

`toNumber` in `src/lib/type-factory.ts` converts strings with `parseFloat`,
which stops at the first character that isn't part of a number. A value
typed with a thousands separator or a unit is silently cut short:

```
"1,000" -> 1      "10%" -> 10      "12px" -> 12
```

The browser provider (`libs/providers/flagsmith-client`) uses `Number()` for
the same conversion and returns the default for these, so a React page and a
Node service reading the same flag get different numbers.

**The fix:** use `Number()`, as the browser provider does, and treat an empty
string as not a number. `123`, `" 42 "` and `"12.5"` still convert;
`"1,000"`, `"10%"`, `"12px"`, `""` and booleans are a type mismatch.

New tests in `src/lib/flagsmith-provider.spec.ts`: a decimal stored as a
string, four partial-number values, and a boolean. The existing tests
(`123`, `" 42 "`, `"not-a-number"`) keep their expected results.

---

## 3. Web: values are returned for disabled flags

Repository: `open-feature/js-sdk-contrib`, `libs/providers/flagsmith-client`.
Issue only; no patch, since it changes behaviour.

`evaluate()` in `src/lib/flagsmith-client-provider.ts` reads the value with
`this._client.getValue(flagKey)`, and the Flagsmith JS SDK's `getValue` returns
`flag.value` whether or not the flag is enabled. The Node and Python providers
both treat a disabled flag as an error (unless `returnValueForDisabledFlags` is
set) and return the caller's default.

Measured: with the flag off and its value `10`, `getNumberValue(key, 0)`
returns `10` in the browser and `0` in Node and Python.

**Suggestion:** give the client provider the same `returnValueForDisabledFlags`
option as the server providers, defaulting to `false` in the next major
version. Until then, document the difference.

---

## How Flagsweep handles these today

Flagsweep models each provider exactly as it behaves now, and every cell in
the table above is a test. It reports a typed read that falls back to its
default, a lossy Node conversion, a web read that ignores "disabled", and two
readers on different providers that disagree, both in `flagsweep audit` and,
as the change is saved, in `flagsweep guard`. If these patches are merged,
the model gets a version check, not a rewrite.
