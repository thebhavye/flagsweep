# Flagsweep on Flagsmith's own frontend

Flagsmith's dashboard is a real React/TypeScript app that uses Flagsmith
flags. It's the fairest test we could find: a large codebase we didn't write,
that reads its flags the way most companies do, through its own helpers.

- Repository: `github.com/Flagsmith/flagsmith`, commit `be2bd72` (2026-11-20), `frontend/`
- 1,451 JavaScript and TypeScript files, 4.6 MB
- Static analysis only. We don't have Flagsmith's own flag states, so this
  measures the scanner and the codemod, not stale-flag verdicts.

## Scan

```
flagsweep scan frontend
```

| | Before wrapper detection | After |
|---|---|---|
| Flag reads found | 22 | **114** |
| Distinct flags | 10 | **48** |
| Wrappers found automatically | — | 4 |
| Reads with a runtime name | 4 | 1 |
| Time (built CLI) | — | **7.5 s** |

The frontend reads flags through helpers such as:

```ts
getFlagsmithHasFeature(key: string) {
  return flagsmith.hasFeature(key)
}
```

Flagsweep found all four (`getFlagsmithHasFeature`, `getFlagsmithValue`,
`getFlagsmithJSONValue`, `getFlagsmithVariant`) with no configuration: a
function that passes its own parameter as the flag name to an SDK read is a
wrapper, and calls to it are reads. Calls are matched to the wrapper's
declaration through the type checker, so an unrelated method with the same
name doesn't count.

Flag names behind constants resolve too, including through the project's
tsconfig path aliases: `Utils.getFlagsmithHasFeature(WAREHOUSES_FLAG)` →
`experimentation_warehouses`.

The one remaining runtime read is a component that takes the flag name as a
prop, `<BetaFlag flagName=…>`; it's reported, not guessed.

### Checked against a text search

A text search for wrapper or SDK calls with a quoted flag name found 94
matches. Flagsweep found 92 of them. The other 2 are example code inside
string literals in Storybook docs (`code: "…flagsmith.hasFeature('show_demo_button')"`),
which aren't flag reads. Flagsweep also found 22 reads the text search can't
see: calls spread over several lines, and `getExperimentFlag` reads.

## Clean

```
flagsweep clean disable_users_as_reviewers frontend --off
```

7.9 s, dry run. Four reads across two files rewritten:

```diff
             {!changeRequest &&
-              showAssignees &&
-              !Utils.getFlagsmithHasFeature('disable_users_as_reviewers') && (
+              showAssignees && (
                 <FormGroup className='mb-4'>
 ...
-                      {!Utils.getFlagsmithHasFeature(
-                        'disable_users_as_reviewers',
-                      ) && (
-                        <Row>
-                          <strong style={{ width: 70 }}> Users: </strong>
+                      <Row>
+                        <strong style={{ width: 70 }}> Users: </strong>
```

## What running it on real code changed in Flagsweep

Each of these was found here, fixed, and now has a regression test:

1. **Wrappers were invisible.** Only 22 of 114 reads were found before
   wrapper detection.
2. **`x && true && y` wasn't folded.** It now becomes `x && y`, which is
   always equivalent; `x && false && y` is correctly left alone.
3. **Lifted JSX kept its old indentation.** It's now re-indented to where the
   removed expression started.
4. **Scans took 23 s.** TypeScript's module resolver probed the disk for every
   import; an in-memory resolver over the scanned files (honouring tsconfig
   paths) cut program creation from 18.2 s to 3.6 s.
5. **The codemod's safety re-scan rebuilt everything per file** (55 s for a
   dry run). It now reuses the parsed program: 7.9 s.

## Reproduce

```sh
git clone --depth 1 https://github.com/Flagsmith/flagsmith.git
npx flagsweep scan flagsmith/frontend
npx flagsweep clean disable_users_as_reviewers flagsmith/frontend --off
```

---

# Flagsweep on Flagsmith's own backend

- Repository: `github.com/Flagsmith/flagsmith`, commit `be2bd72`, `api/`
- 1,982 Python files (Django)

## It reads flags through OpenFeature

The first scan found **0 reads**. A text search for the Flagsmith SDK's
`is_feature_enabled` and `get_feature_value` found none either: the backend
never calls the SDK directly. It reads its flags through **OpenFeature**, with
Flagsmith's OpenFeature provider (`integrations/flagsmith/client.py`):

```python
if openfeature_client.get_boolean_value(
    "get_current_api_usage_deprecated",
    default_value=False,
    evaluation_context=organisation.openfeature_evaluation_context,
):
```

Flagsweep now reads OpenFeature too. Before rewriting anything we read the
provider's source (`openfeature_flagsmith/provider.py`) for the exact rules:

- `get_boolean_value` returns whether the flag is **enabled**, not its value;
- typed reads (`get_string_value`, `get_integer_value`, `get_float_value`,
  `get_object_value`) return the value only if the flag is enabled **and** the
  value is an instance of the requested type; otherwise OpenFeature returns the
  caller's **default argument**;
- object reads parse a JSON string.

## Scan

| | |
|---|---|
| Reads found | **13 reads of 10 flags**. A text search for `get_*_value(` finds 14; the 14th is example code in a docstring (`integrations/flagsmith/client.py`), which isn't a read |
| Behind a constant | `get_string_value(WAREHOUSES_FLAG, …)` → `experimentation_warehouses`, the same flag the frontend reads |
| Time | **3.9 s** (first version: 55 s) |

The first version parsed every file and walked every syntax tree on each round
of wrapper detection. Now a file is parsed only if its text contains a method
name being looked for, or an import that matters points at it, and each file's
calls are collected once. Same 13 results, file for file and line for line.

## Clean

```
flagsweep clean get_current_api_usage_deprecated api --off
```

Three reads in two files, each a multi-line `if … else`:

```diff
-from app_analytics.analytics_db_service import get_total_events_count
 from app_analytics.influxdb_wrapper import get_current_api_usage
 ...
-        if openfeature_client.get_boolean_value(
-            "get_current_api_usage_deprecated",
-            default_value=False,
-            evaluation_context=organisation.openfeature_evaluation_context,
-        ):  # pragma: no cover
-            api_usage = get_total_events_count(
-                organisation,
-                date_start=subscription_cache.current_billing_term_starts_at,
-            )
-        else:
-            api_usage = get_current_api_usage(
-                organisation_id=organisation.id,
-                date_start=subscription_cache.current_billing_term_starts_at,
-            )
+        api_usage = get_current_api_usage(
+            organisation_id=organisation.id,
+            date_start=subscription_cache.current_billing_term_starts_at,
+        )
```

A typed read falls back to its default when the flag is off:

```
flagsweep clean experimentation_warehouses api --off
```

```diff
 def get_warehouses_flag_config(organisation: Organisation) -> dict[str, object]:
-    raw = get_openfeature_client().get_string_value(
-        WAREHOUSES_FLAG,
-        default_value="{}",
-        evaluation_context=organisation.openfeature_evaluation_context,
-    )
     try:
-        parsed = json.loads(raw)
+        parsed = json.loads("{}")
```

## What running it on this code changed

1. **OpenFeature reads were invisible.** Added, with the provider's semantics.
2. **`from . import helpers` wasn't recorded**, so `helpers.flag_on(...)` and
   `names.CONSTANT` didn't resolve. Fixed for wrappers and constants.
3. **Regenerated imports used `\n` in a CRLF checkout**, so a one-name change
   showed every line of the import as changed. Generated text now follows each
   file's line endings.
4. **Scans took 55 s.** Now 3.9 s.

The first three have regression tests; the speed-up was checked by comparing
the full results before and after.

---

# Mismatch checks on Flagsmith's code

Without Flagsmith's own flag states we can't say whether its code disagrees
with its Flagsmith, but we can check that the scanner records the right
things, and only those.

| | Frontend | Backend |
|---|---|---|
| Reads comparing the value or variant with a literal | **1** | 0 |
| Typed OpenFeature reads | — | **1** (`get_string_value`, default `"{}"`) |
| Text search for comparisons on a flag read | 1 | 0 |

The frontend comparison is in `common/utils/onboardingEntry.ts`:

```ts
const flag = flagsmith.getExperimentFlag('onboarding_quickstart_flow')
...
flag?.enabled && flag.variant !== 'control' ? 'single_page' : 'control'
```

The first version only followed `.value` and missed it. Experiment flags carry
a `.variant`: the key of the variant the identity was bucketed into. We read
the Flagsmith engine (`variant: variant.key ?? null`, otherwise
`CONTROL_VARIANT = 'control'`), and `.variant` comparisons are now checked
against the flag's variant keys and `"control"`. `'control'` is always valid,
so this one is correctly not reported.

# Experiment exposure on Flagsmith's frontend

Two flags are read with `getExperimentFlag()`, so they're experiment flags:
`signup_corporate_only` and `onboarding_quickstart_flow`. Every place that
shows their variant records an exposure. The only other read is an
`enabled` check in an end-to-end test, which doesn't reveal a variant and is
correctly not reported.

One latent trap: `Utils.getFlagsmithVariant(key)` returns
`getAllFlags()[key]?.variant`, which records no exposure. It isn't called
anywhere today. If someone uses it for an experiment flag, Flagsweep finds it
as a wrapper and reports the call.

---

# Other people's code: open-source projects that use Flagsmith

We searched GitHub for applications that use the Flagsmith SDKs (leaving out
docs, examples and Flagsmith's own repositories) and ran Flagsweep on seven.
Without access to their Flagsmith, this measures what can be proven from code
alone: name collisions, dead flag definitions, cross-service reads, experiment
exposure, and how much of each codebase Flagsweep can actually see.

## bcgov/mds: British Columbia's Mines Digital Services

`github.com/bcgov/mds`, commit `c5e81d6` (2026-11-20). A government
monorepo: a Python API and two TypeScript web apps sharing a common package.
3,135 files.

| | First run | After the fixes below |
|---|---|---|
| Flag reads | 79 | **146** |
| Distinct flags | 43 | **42** |
| Reads with a runtime name | 107 | **3** |
| Reads that "could be any flag" | 106 | **0** |
| Wrappers found | 2 | **3** |

**What it found in their code**
- **11 flags are read by both the Python API and the web apps**, for example
  `tsf_v2`, `global_search_v2` and `now_file_management`. These are the flags
  where the two sides can disagree; all 11 are on/off reads today, which every
  provider resolves the same way.
- **One dead flag definition.** `Feature.FLAGSMITH = "flagsmith"` in
  `services/common/src/utils/featureFlag.ts` is never referenced in the
  TypeScript or Python code: a leftover, likely a test flag.
- No two flag names differ only by case or a typo, and no experiment flags.
  The 3 remaining runtime-name reads are generic helpers
  (`isFeatureEnabled(feature)`, `is_feature_enabled(feature)`,
  `Feature[featureFlag]`), reported as such.

**What their code found in Flagsweep** (all fixed, with regression tests)
1. **Each package has its own tsconfig.** The web apps' `tsconfig.json`
   files map `@mds/common/*` to `../common/src/*`; Flagsweep only read the
   tsconfig at the scan root. Now each file uses its nearest tsconfig or
   jsconfig, following `extends`.
2. **Exact aliases matched as prefixes.** `@mds/common` (no `*`) matched
   `@mds/common/utils/featureFlag` and resolved to the package's index file.
   A pattern without `*` now matches only itself, and the longest prefix wins,
   as in TypeScript.
3. **A typed wrapper read as "any flag".** Their
   `isFeatureEnabled(feature: Feature)` calls `flagsmith.hasFeature(feature)`.
   The parameter's type is the whole `Feature` enum, so that one line counted
   as a read of all 37 flags, and marked every flag as "could be another
   flag", which would have blocked `clean` for all of them. A parameter
   forwarded to the SDK now makes a wrapper whatever its type.

## threefoldtech/threefold_connect_wallet

`github.com/threefoldtech/threefold_connect_wallet`, commit `e52dbe3`
(2024-05-23). A Vue wallet app.

| | First run | With Vue support |
|---|---|---|
| Files scanned | 98 | **148** |
| Flag reads | 22 | **38** |
| Distinct flags | 14 | **23** |

**What it found in their code**
- **A mislabelled assignment.** `initializationService.ts:129` sets
  `window.bridgeFees = flagsmith.getValue('stellar-url')`, the Stellar server
  URL, one line after `window.stellarServerUrl` is set from the same flag.
  `window.bridgeFees` is never read: the bridge page (`Bridge.vue:105`) reads
  its fees from the `bridge-fees` flag directly. So it's dead and harmless
  today, and a trap for anyone who later trusts `window.bridgeFees`.

**What their code found in Flagsweep**
4. **Vue components weren't scanned at all**, so 16 reads of 9 flags were
   invisible, the bridge fees among them. Flagsweep now reads the `<script>`
   and `<script setup>` blocks of `.vue` and `.svelte` files, with the
   component's own line numbers, and `clean` rewrites them and leaves the
   template and styles byte for byte.

## The rest

`NoRiskClient/noriskclient-launcher` (5 reads), `WasiqB/ultra-reporter-app`
(4), `open-feature/playground` (4, OpenFeature: the `fib-algo` reads compare
with `"recursive"`, `"memo"`, `"loop"` and `"binet"`),
`flickit-platform/flickit-frontend` (1) and `SBRG/lifelike-website` (a
`getConfigValue` wrapper that nothing calls): no collisions, no exposure gaps.

## Honest summary

We found no bug that affects users in these projects: what's provable from
code alone was two leftovers. Real bugs of the kinds Flagsweep catches need
the flag values too (`audit`, `guard`), which only each project's own
Flagsmith has. Running on their code did find four real gaps in Flagsweep,
all now fixed: on `bcgov/mds` it went from seeing 79 reads to 146, with no
reads mistaken for "any flag".
