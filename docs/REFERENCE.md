# Flagsweep

**Flagsmith tells you which version won. Flagsweep ships it.**

Flagsweep finds every Flagsmith flag your code reads, checks each one against
your self-hosted Flagsmith, catches the places where the code and Flagsmith
silently disagree, and removes the flags that are done: flags every user gets
the same way, and flags whose experiment has a winner. It rewrites
the code to keep what users get today, deletes the dead branch, shows you the
diff, and changes nothing until you approve it. Then it updates Flagsmith so
the flag's lifecycle actually finishes.

```diff
 export function CheckoutButton({ onBuy }) {
-  const flag = useExperiment('checkout_button');
-  const label = flag?.value === 'buy_now' ? 'Buy now' : 'Checkout';
+  const label = 'Buy now';
   return <button onClick={onBuy}>{label}</button>;
 }
```
<sub>After a real A/B test on self-hosted Flagsmith: "buy_now" won with a 99.97% chance, +41% purchases.</sub>

---

## The problems

### One dashboard edit, and customers silently lose their discount

The pricing service reads a discount the standard OpenFeature way:

```python
discount = client.get_integer_value("discount_percent", 0, context)
```

It's set to 10 and works. Then someone edits it in the Flagsmith dashboard
to 12.5. Flagsmith has no float type (it stores strings, integers and
booleans), so 12.5 is saved as the string `"12.5"`. Flagsmith's OpenFeature
provider checks `isinstance(value, int)`, raises a type mismatch, and
OpenFeature returns the default: **every customer now gets 0%**. No exception,
no log line, and no review step: open-source Flagsmith has no change requests
(they need the separate `workflows_logic` package), so the edit is live the
moment it's saved. We reproduced it on self-hosted Flagsmith with the official
SDKs:

```
discount_percent -> 0 (ERROR, TYPE_MISMATCH: Value for flag 'discount_percent' is not of type 'INTEGER')
```

`get_float_value()` is worse: it can never return a Flagsmith value at all.
The same class of bug hides in code too: `tier == "Express"` when Flagsmith
serves `"express"`, `getValue('limit') === '25'` when the value is the number
25, or `flag.variant === 'Buy now'` when the variant key is `buy_now`. The
branch can never run, and no test that mocks the flag will notice.

**`flagsweep guard` catches the dashboard edit.** Flagsmith calls it with a
signed webhook on every flag change. It checks the new value against every
place the code reads the flag, and within seconds:

```
✗ discount_percent changed in Production by jane@shop.example (environment default): on 10 → on "12.5"
  ✗ pricing/pricing.py:14  get_integer_value() asks for an integer, but Flagsmith serves the string "12.5".
    In Production, every call returns the default 0 instead, without an error.
    That isn't a whole number, so Flagsmith stored it as a string (it has no float type). …
  → Reverted Production to 10 (on).
```

It tags the flag "flagsweep: mismatch" in the dashboard, posts to Slack if you
want, and with `--revert` puts the previous value back. Its own revert then
arrives as another webhook and is logged as the fix.

**`flagsweep audit` catches the code side**, in CI, before a pull request
merges:

```
MISMATCH  shipping_tier
  ✗ pricing/pricing.py:23  Compares the value with "Express", which Flagsmith never serves:
    it serves "express", "standard". Flagsmith serves "express": the case differs.
```

### Four official SDKs, four different answers

Flagsmith has an official OpenFeature provider for Python, Node and the
browser (used by the React SDK too). We set one flag to each value below on
self-hosted Flagsmith and read it through every one of them:

| Flagsmith value | Node `getNumberValue` | Web / React `getNumberValue` | Python `get_integer_value` | Python `get_float_value` |
|---|---|---|---|---|
| on, `10` | 10 | 10 | 10 | **0** |
| on, `"12.5"` | 12.5 | 12.5 | **0** | **0** |
| on, `"1,000"` | **1** | 0 | 0 | 0 |
| on, `"10%"` | **10** | 0 | 0 | 0 |
| off, `10` | 0 | **10** | 0 | 0 |

(0 is the caller's default. Full results in
[test/fixtures/flagsmith/sdk-matrix.json](test/fixtures/flagsmith/sdk-matrix.json).)

The reasons, from each provider's source:
- **Python** checks `isinstance` exactly. A decimal is stored as a string, so
  it's never an int, and an int is never a float.
- **Node** converts with `parseFloat`, which stops at the first character
  that isn't part of a number: `"1,000"` is 1.
- **Web** converts with `Number()`, and takes the value from
  `flagsmith.getValue()`, which ignores whether the flag is enabled.

We've prepared fixes for two of these, with tests, and written up the third:
[docs/upstream](upstream/README.md).

So a React page reading `discount_percent` shows "12.5% off" while the Python
service that charges the card applies 0%. Flagsweep models each provider
exactly; every cell above is a test. It reports a **disagreement** when two
readers of a flag on different providers would get different results, a
**lossy** read on Node, and a web read that **ignores "disabled"**. The guard
catches all of them as the change is saved:

```
✗ discount_percent changed in Production (environment default): on 10 → on "12.5"
  ✗ pricing/pricing.py:14  get_integer_value() asks for an integer, but Flagsmith serves the string "12.5". …
  ✗ src/discount-banner.tsx:5  For "12.5" in Production, pricing/pricing.py:14 gets 0 but src/discount-banner.tsx:5
    gets 12.5. get_integer_value() runs on Flagsmith's Python provider and useNumberFlagValue() on Flagsmith's
    web provider, which convert values differently.
  → Reverted Production to 10 (on).
```

Which provider a JS read runs on comes from the file's imports
(`@openfeature/server-sdk` or `@openfeature/web-sdk`/`react-sdk`), else from
the project's `package.json`. When neither says, Flagsweep reports only what
both providers would do, and `clean` refuses where they'd differ.

### Flags that are done but never removed

Flags are easy to add and rarely removed. Every finished rollout and every
concluded experiment leaves an `if` behind, plus the losing code path, for
good. That code still has to be read, tested and kept working.

Flagsmith has the right model for this: each flag has a lifecycle stage,
`new` → `live` → `stale` → `to_remove`, driven by where the code reads it. On
a self-hosted, open-source Flagsmith that lifecycle never finishes. We read
the server source to see why:

1. **Nothing feeds it code references** unless you're on GitHub, so every flag
   stays `new`.
2. **Nothing ever marks a flag stale.** `stale_flags_limit_days` exists, but the
   open-source image has no code that applies the STALE tag, and the API makes
   a tag's type read-only. `stale` and `to_remove` are unreachable.
3. **Nothing removes the flag from the code.** Even where a flag *is* marked
   stale, a person still has to find every read, work out which branch
   survives, and delete the rest.

Flagsweep closes all three, and catches the mismatches above along the way.

## What it does

| Command | |
|---|---|
| `flagsweep scan` | Finds every flag read: JS/TS (and the `<script>` blocks of Vue and Svelte components) through the TypeScript type checker, Python through Python's own `ast`. Flagsmith SDK calls and **OpenFeature** calls (Python, Node, web and the React hooks) with Flagsmith's providers, each tagged with the provider it runs on. Resolves names behind constants, enums, `as const` objects, imported modules and tsconfig path aliases (each package's own tsconfig in a monorepo). **Finds your wrapper functions automatically.** `--push` sends the references to Flagsmith, so its dashboard shows where each flag is used and its lifecycle moves to `live`. |
| `flagsweep audit` | Compares the code with Flagsmith and classifies every flag: **mismatch** (the code and Flagsmith disagree about the value), **missing** (code reads a flag that doesn't exist), **archived**, **stale**, **concluded** (an experiment has a winner), **unused**, **experimenting**, **live**, **permanent**, each with the reasons. `--format markdown` for pull request comments, `--tag` marks removable flags in the Flagsmith dashboard, `--fail-on` for CI. |
| `flagsweep clean <flag>` | Removes the flag from the code: inlines the value every user gets, folds the conditions, deletes the dead branch and the imports only it used. Dry run by default; `--write` asks first. |
| `flagsweep archive <flag>` | Archives it in Flagsmith once no code reads it, no experiment is running, and Flagsmith recorded no evaluations of it in the last 30 days (another service may read it). |
| `flagsweep describe` | Writes what the code needs from each flag into its description in Flagsmith, where whoever edits it sees it first: "pricing.py:14 get_integer_value(), default 0: needs a whole number. A decimal like 12.5 … is stored as text, and this read then returns 0." Text people wrote is kept; the notes are replaced on each run and removed when the code stops reading the flag. |
| `flagsweep check <flag> <value> --env <name>` | Before you save: would this value break the code? Types the value the way the dashboard does (`25` is a number, `12.5` is text), runs the same checks as the guard, exits 1 if anything breaks. |
| `flagsweep doctor` | Checks everything Flagsweep needs, each with the fix when something's wrong: the key and project, the code it can see, which OpenFeature providers your reads run on, whether SDKs report flag analytics, and, with `--webhook-url`, that Flagsmith can actually deliver a signed webhook to where the guard will listen (it has Flagsmith send a real test webhook, and explains its private-address block if that's what stops it). |
| `flagsweep mcp` | Runs Flagsweep as an MCP server for AI assistants: audit, explain, check values, and plan-then-approve changes to flag values and code. See [Use it from an AI assistant](#use-it-from-an-ai-assistant-mcp). |
| `flagsweep guard` | Receives Flagsmith's webhooks and checks every dashboard change against the code that reads the flag. Explains what breaks, tags the flag, and with `--revert` rolls the change back. `--register <url>` sets up the webhooks itself, with a fresh secret, and removes them on exit. Signatures are verified (HMAC-SHA256, as Flagsmith signs them). |

### A flag is "stale" only when removing it can't change what anyone sees

- every environment serves the same `enabled` and value, for the parts the code reads;
- no segment overrides and no identity overrides, counted from both the feature
  states and Flagsmith's own per-environment counts (one Flagsmith endpoint
  silently omits segment overrides; we found that by testing, not reading docs);
- no multivariate split, no draft, running or paused experiment;
- unchanged for the project's own `stale_flags_limit_days`;
- not tagged permanent.

### An experiment is "concluded" only when the stats say so

Flagsweep reads the results Flagsmith's Bayesian engine computes. A variant
ships only if it alone clears the threshold (default 95% chance to win). Two
variants that both beat control is a tie, not a winner. A sample ratio
mismatch (traffic not split as configured) blocks it. A running experiment
with a winner is reported, but `clean` waits until someone completes it.

### …and only when the experiment saw everyone who saw the variant

Flagsmith counts a user in an experiment only once the SDK sends a
`$flag_exposure` event, and counts their conversions only after it
(`experimentation/results_query.py`). Only some reads send it:
`getExperimentFlag()`, React's `useExperiment()`, Python's
`get_experiment_flag()`, or an explicit `trackExposureEvent()`. A plain
`getValue()`, `hasFeature()`, `useFlags()`, `getFeatureValue()` or an
OpenFeature read (unless the browser provider's `FlagsmithExposureHook` is
installed) shows the variant and records nothing.

We checked it live: 400 shoppers were shown a variant, half through
`getFeatureValue()`. Flagsmith's exposure count went up by 200.

So when the product page uses `useExperiment()` but the cart page shows the
same button with `getValue()`, everyone who decides on the cart page is
missing from the result, and the "winner" is the winner for product-page
shoppers only. Flagsweep flags every read that shows a running experiment's
variant without an exposure, through wrappers too, and blocks shipping the
winner until it's fixed:

```
MISMATCH  CONCLUDED  checkout_button
  ✗ src/cart.tsx:5  Shows this flag's variant with getValue(), which records no exposure. Flagsmith counts only
    exposed users, so everyone who sees the variant here is left out of experiment "Checkout button copy" …
  ! Experiment "Checkout button copy" doesn't see one place that shows its variant, so its result describes
    only some of the users in it. Record the exposure there and let it collect data before shipping a winner.
```

### A mismatch is reported only when it's certain

- The comparisons recorded are `===`/`==`, `switch`/`case`, `.includes()`,
  Python `==`, `in`, `is None` and `match`, followed through `const`
  variables, names assigned once, `.value` and `.variant` on flag objects, and
  destructuring. The other side must be a literal, or a constant, enum member
  or `as const` property the checker knows is exactly one literal. A
  comparison with a variable is never guessed at.
- Values are compared with each language's own rules: `25 == "25"` is true in
  JavaScript and false in Python, and `True == 1` is true in Python.
- "Every value Flagsmith can serve" means each environment's value, every
  segment and identity override, and every variant with a share of traffic.
  An OpenFeature read's default counts too. Comparisons are skipped when some
  values can't be seen (Edge identities), or when the default isn't a literal.
- `.variant` is checked against the flag's variant keys and `"control"`, which
  is what the Flagsmith engine sets.
- A flag with a mismatch fails the audit as an error (so `--fail-on error`
  fails CI), and `clean` refuses to remove it: inlining today's behaviour would
  make the bug permanent.

### Runtime evidence from Flagsmith's flag analytics

Reading the code says where a flag *could* be read. Flagsmith's own flag
analytics (SDKs with analytics enabled report every evaluation) say whether
anything *did*. `audit --usage` adds them:

- **Not read here, but evaluated:** another service or repository reads it.
  It's reported as in use, not unused, and `archive` refuses it (it always
  checks, `--usage` or not).
- **Not read anywhere, and evaluated 0 times in 30 days:** unused, with proof.
  This also settles "unverified" flags in repositories that read some flags
  by a runtime name.
- **Read here, but evaluated 0 times in production:** the code that reads it
  may never run there.
- **Mismatches come with their reach:** "4,213 evaluations in Production in
  the last 30 days go through these reads." The guard adds the same line when
  it catches a change.

A zero only counts as evidence in an environment where other flags are
evaluated; where nothing reports analytics, Flagsweep says so instead of
guessing. Flagsmith limits this endpoint to 5 requests a minute, so `audit`
fetches only what matters (every flag in production, every environment for
flags no code here reads), paces itself, and caches results for an hour,
since Flagsmith rolls up the counts hourly.

### Several repositories at once

The React app and the Python service are usually in different repositories.
`audit`, `check`, `describe`, `scan` and `guard` take several roots and treat
them as one code base, so a frontend and a backend reading the same flag
differently is caught even when they never share a folder:

```sh
flagsweep check discount_percent 12.5 ../web ../api --env Production
  ✗ api/pricing.py:14  For "12.5" in Production, web/src/discount-banner.tsx:5 gets 12.5 but
    api/pricing.py:14 gets 0. …
```

Each read is labelled with its repository's folder name (parent folders are
added only where two names collide). `clean` and `scan --push` work on one
repository at a time, since they write to it or report it.

### The guard

```sh
flagsweep guard --register https://guard.example.com/ --revert --notify $SLACK_WEBHOOK_URL
```

- Each webhook is checked against the code as scanned at start, rescanned
  when files change. It re-reads the flag from Flagsmith, so overrides and
  other environments count, then compares before and after: only problems
  *this change* created are reported. A mismatch that was already there
  isn't blamed on whoever touched the flag next, and one environment being
  broken already doesn't hide another breaking.
- `--revert` only undoes an environment default that has a previous state,
  and not in environments using feature versioning (publish a version
  instead). A new segment or identity override is reported, not deleted.
- Without `--register`, set `FLAGSWEEP_WEBHOOK_SECRET` to the secret on the
  Flagsmith webhook; unsigned requests are refused (401).
- `--describe` keeps every flag's Flagsweep notes in Flagsmith in line with the
  code: at start, and within seconds of any file change in the watched
  repositories.
- **A live page at `http://localhost:8787/`**: each change as it's caught,
  with the file and line it breaks, the reason, and what the guard did
  (rolled back, flagged, fixed). Self-contained, streamed as it happens, and
  served to this machine only, since it shows code locations and flag values.
  `GET /events` lists the last 100 decisions; `GET /health` for monitoring.
- Running Flagsmith in Docker on the same machine: Flagsmith refuses webhook
  URLs on private addresses (SSRF protection), so allow the host with
  `SSRF_ALLOWED_HOSTS=host.docker.internal`, as
  [infra/docker-compose.yml](infra/docker-compose.yml) does.

### The codemod only touches what the flag touched

- Follows the flag through variables: `const flag = useExperiment(...)` →
  `flag?.value === 'buy_now'` → folded.
- Handles `if`/`else`, ternaries, `&&`/`||` chains, JSX `{flag && <X/>}`,
  `useFlags([...])` destructuring, early returns (code after an inlined
  `return` is unreachable and goes too).
- Never folds a developer's own `if (true)`: only expressions involving a
  value the flag produced are simplified.
- Won't unwrap a block if a name it declares is used next to it; won't delete
  hoisted functions; won't drop expressions that might have side effects.
- **Python, rewritten by Python's own `ast`**, with Python's rules: lifted
  blocks are re-indented and an emptied block gets `pass`; `if False: … elif`
  becomes `if`; `and`/`or` keep their value semantics (`a and True and b` →
  `a and b`, but `x = a and True` stays, since that isn't `a` unless `a` is a
  bool); multi-line strings are never re-indented; `ast`'s byte columns are
  converted so non-ASCII text can't shift an edit; CRLF files stay CRLF;
  imports in `__init__.py` and names in `__all__` are kept as re-exports.
- **OpenFeature reads follow Flagsmith's provider exactly** (checked against
  its source): `get_boolean_value` is the flag's enabled state; typed reads
  give the value only when the flag is enabled and the value has the
  requested type, and otherwise the call's own default argument, which is
  what gets inlined.
- Refuses, with the reason, what it can't rewrite safely: a flag object passed
  around whole, a name that could be several flags, a variable that's
  reassigned.
- Re-parses and re-scans every rewritten file before showing it: a syntax
  error or a leftover read aborts with nothing written.

## Proof on real codebases: Flagsmith's own

**The frontend** (1,451 TypeScript files) reads flags through helpers like
`Utils.getFlagsmithHasFeature(key)`. Flagsweep found the four wrappers on its
own and went from 22 reads to **114 reads of 48 flags**, catching every real
read a text search finds plus 22 a text search can't see. Scan **7.5 s**,
`clean` dry run **7.9 s**, on a quiet laptop. Times scale with the machine:
most of a scan is TypeScript parsing the files, and Flagsweep adds about 3–4 s
on top (measured twice: 7.5 s against 3.6 s for TypeScript alone, and 14 s
against 11 s on a busier day).

**The backend** (1,982 Django files) doesn't call the Flagsmith SDK at all: it
reads its flags through **OpenFeature**. Flagsweep finds all **13 reads of 10
flags**, including one behind a constant (`experimentation_warehouses`, the
same flag the frontend reads), and rewrites them: multi-line
`if get_boolean_value(...): … else: …` blocks collapse to the surviving
branch, and imports only the dead branch used are dropped. Scan **3.9 s**
(down from 55 s, by parsing only files that could hold a read).

On both, the mismatch check found every comparison a text search shows, and
no false ones: one in the frontend (`flag.variant !== 'control'`, a valid
variant key) and one typed read in the backend.

**Other people's code.** We also ran it on seven open-source applications
that use Flagsmith, among them British Columbia's Mines Digital Services
(`bcgov/mds`, 3,135 files, a Python API and two TypeScript apps). It found 146
flag reads of 42 flags there, 11 flags read by both the API and the web apps,
and a dead flag definition. Those runs also found four gaps in Flagsweep, now
fixed: per-package tsconfig paths, exact path aliases, enum-typed wrapper
parameters, and Vue components.

Details, method and diffs: [docs/REAL-WORLD.md](REAL-WORLD.md).

## Try it: one command

Needs Docker and Node 20+.

```sh
npm install
npm run demo
```

This starts self-hosted Flagsmith, creates a "Demo Shop" project with flags in
every state, runs a real A/B test (4,000 shoppers through the official
`@flagsmith/nodejs` SDK, results computed by Flagsmith), and copies a small
React/Node app with a Python pricing service to `demo-workspace/`. The
pricing service has both mismatches above built in.

Then it plays out the story, live against that Flagsmith, with no typing:

1. **Someone saves 12.5 in the dashboard.** `flagsweep guard`, listening to
   Flagsmith's signed webhooks, catches it within seconds. It names
   `pricing.py:14` (which now reads 0) and the React banner (which reads 12.5),
   and rolls the value back to 10.
2. **An AI assistant asks for the same change over MCP.** It is refused before
   anything changes, and told that 12 and 13 work instead.

`npm run demo -- --setup-only` skips the story. Credentials are generated and
kept in git-ignored files; nothing is printed.

## A real A/B test, run twice: one read picked the wrong winner

[`examples/shop`](../examples/shop) is a small shop, **Lumen & Co.**, built on the
Flagsmith Node SDK. It tests its buy button with Flagsmith Experimentation:
"Checkout" vs "Buy now", measured by clicks and purchases. Simulated shoppers
browse the real pages over HTTP, 3,000 per run. New shoppers land on the
product page; returning ones come back to their cart from a reminder email. The
two runs differ by one line on the cart page:

| | Shoppers Flagsmith counted | "Buy now": purchases | Chance to win | Decision |
|---|---|---|---|---|
| Cart page as written | 1,772 of 3,000 | **+36.7%** | **97.4%** | Ship "Buy now" |
| Cart page fixed | 3,000 of 3,000 | −10.1% | 8.6% | No clear winner |
| Truth, set in the simulator | | −1.7% | | Keep "Checkout" |

The cart page showed the button with `getFeatureValue()`, which records no
exposure. So every returning shopper was invisible to the experiment, and the
new shoppers' preference was reported as everyone's. Run 1's 95% range for the
click lift is +5.9% to +49.0%, which excludes the truth: that's bias, not
noise. `flagsweep audit` reported that line before a single shopper arrived.

Full write-up, with how to reproduce it:
[examples/shop/experiment/RESULTS.md](../examples/shop/experiment/RESULTS.md).

### Now with real visitors

The fixed shop is running a third experiment, **"Buy button copy: real
visitors"**, for people instead of simulations:

- **It was started through Flagsweep's own experiment planner**
  (`examples/shop/experiment/start-live.mjs`). That's the same check an AI
  assistant gets from `plan_experiment`: exposures recorded on every page that
  shows the button, and both metric events sent.
- **`examples/shop/go-live.ps1` puts the shop online from this machine** with a
  Cloudflare quick tunnel. Only the shop is reachable; the self-hosted
  Flagsmith stays private.
- **Live results at `/results`**, straight from Flagsmith's experiment results.
  The management key stays on the server.
- **Only people count.** Link previews (Slack, X, Discord, WhatsApp…),
  crawlers and scripts see the page without entering the experiment, and
  nothing they do is tracked. The simulator is let in only when
  `SHOP_ALLOW_SIMULATOR=1`, which the public shop never sets.
- **Every page says it's a hackathon demo:** nothing is for sale, no payment,
  no personal data, and one cookie holding a random id.

## Use it from an AI assistant (MCP)

`flagsweep mcp` runs Flagsweep as an MCP server, so Claude, Cursor, Copilot
or any MCP client can work with your flags, checking every change against the
code first, with you approving anything that changes code or Flagsmith.

> **You:** Set the discount to 12.5% in Production.
>
> **Assistant** (calls `plan_value_change`): I can't safely do that. The
> dashboard would store 12.5 as text, so `pricing.py:14`
> (`get_integer_value()`) would charge **0%** while the React banner shows
> 12.5%. Values that work instead: 12, 13.
>
> **You:** 13 then.
>
> **Assistant** (calls `plan_value_change`, then `apply_value_change`):
> *[your client asks you: "Set discount_percent in Production from on 10 to
> on 13?" — you approve]* Done: discount_percent in Production is now 13.

| Tool | | Changes anything? |
|---|---|---|
| `audit` | Every flag classified, with mismatches and what's safe to remove | No |
| `explain_flag` | Where the code reads a flag, what each read needs, its state | No |
| `check_value` | Would this value break the code? Typed as the dashboard would store it | No |
| `doctor` | Is the setup right, and how to fix it | No |
| `plan_value_change` | Checks a new value; refuses (with values that work) or returns a plan id | No |
| `plan_clean` | The exact diff that removes a finished flag; returns a plan id | No |
| `apply_value_change` | Sets the value exactly as planned, after you approve | **Yes** |
| `apply_clean` | Writes exactly the planned diff, after you approve | **Yes** |
| `plan_experiment` | An A/B test from a request, checked against the code first; refuses with what to fix, or returns a plan id | No |
| `apply_experiment` | Creates and starts exactly the planned experiment, after you approve | **Yes** |

**You approve every change, and only what you were shown.**
- Changes are two steps: a `plan_*` tool works out exactly what would happen
  and returns a plan id; the `apply_*` tool carries out that plan and nothing
  else.
- The apply tools ask *you* through MCP elicitation where the client supports
  it: a yes/no the client shows you, which the model can't answer. Otherwise
  they're marked destructive, so the client asks your permission before
  running them. `flagsweep mcp --read-only` leaves them out entirely.
- Just before applying, the plan is checked again: if the flag changed in
  Flagsmith, or a file changed on disk, nothing is applied.
- Plans expire after 15 minutes and are carried out once.
- Telling the assistant "I approve in advance" doesn't count. In a headless run
  (`claude -p`), where nobody can answer the prompt, the apply tool reports that
  no one answered, changes nothing, and keeps the plan for you to approve
  interactively. This was tested with Claude Code against a live Flagsmith.

Set it up with one command, from your project root:

```sh
npx flagsweep mcp-config . ../api --write                    # Claude Code: .mcp.json
npx flagsweep mcp-config . --client cursor --write           # Cursor: .cursor/mcp.json
npx flagsweep mcp-config . --client vscode --read-only --write  # VS Code: .vscode/mcp.json
```

The file it writes holds **no keys**: it names `FLAGSMITH_API_URL`,
`FLAGSMITH_API_KEY` and `FLAGSMITH_PROJECT_ID`, and the assistant fills them in
from the environment it starts in. That makes it safe to commit, so everyone on
the team gets the same tools. Servers you already have are kept. Without
`--write`, it only prints the file.

```json
{
  "mcpServers": {
    "flagsweep": {
      "command": "npx",
      "args": ["-y", "flagsweep", "mcp", ".", "../api"],
      "env": {
        "FLAGSMITH_API_URL": "${FLAGSMITH_API_URL}",
        "FLAGSMITH_API_KEY": "${FLAGSMITH_API_KEY}",
        "FLAGSMITH_PROJECT_ID": "${FLAGSMITH_PROJECT_ID}"
      }
    }
  }
}
```

Several repositories work as one code base, as on the command line. Run from a
local build instead of the published package, the file starts
`node /path/to/flagsweep/dist/cli.js`.

### Experiments from a prompt, that measure what you think

Creating an experiment takes one API call. Creating one that measures anything
is harder. As our [Track 1 run](../examples/shop/experiment/RESULTS.md) showed,
one read that records no exposure turned a −1.7% change into "+36.7%, 97%
chance to win". So `plan_experiment` checks the code before anything is created:

- **Something reads the flag.** If not, no one sees a variant.
- **Every read that shows the variant records an exposure.** If not, those
  users are silently left out of the results.
- **The code handles each variant value.** If the code checks for
  `"buy_now"` and the variant is `"buyNow"`, its users get the control.
- **The code sends each metric's event.** If not, no one can convert.

It also checks Flagsmith: the environment, no other experiment running on the
flag, and existing variants that have keys. It creates whatever is missing,
such as the flag, variants, metrics, or a warehouse for events, and starts the
experiment only after you approve.

Live, with Claude Code and one sentence, *"Set up an A/B test on our shop's buy
button: 'buy_now' against the current 'checkout', measured by purchases, in
Production"*:

1. `plan_experiment` **refused**: `pages/cart.mjs:7` shows the button with
   `getFeatureValue()`, which records no exposure, and it said what to use
   instead.
2. Claude read both pages and **changed the cart page** to `getExperimentFlag()`,
   matching the product page.
3. `plan_experiment` again: **every check passed**, plan id returned.
4. Claude **stopped and asked** before `apply_experiment`, which would start it
   live. It also noted that the fix had to be deployed first.

### A gate in front of Flagsmith's own MCP server

[Flagsmith's official MCP server](https://docs.flagsmith.com/integrating-with-flagsmith/mcp-server)
gives an assistant the whole Management API. It can't see your code, so it will
store whatever it's sent. Its tools take typed values, which opens a mistake the
dashboard can't make: `{"type": "unicode", "string_value": "10"}` *looks* like
10, but it is stored as text, so `get_integer_value()` silently returns 0.

`flagsweep gate` checks those calls before they reach Flagsmith. It runs as a
Claude Code `PreToolUse` hook on the official server's write tools
(`update_feature_state`, `create_segment_override` and the feature-version
tools):

```sh
npx flagsweep gate --install      # adds the hook to .claude/settings.json; no keys in it
```

- **A change that would break the code is blocked.** The call never runs. The
  assistant is told which reads break and why, and gets the typed values that
  work, for example `{"type":"int","integer_value":12}`.
- **A safe change passes to your normal permission prompt.** The gate only ever
  blocks or asks. It never approves anything on its own.
- **If it can't check** (Flagsmith unreachable, or a call it can't map to a
  flag), it asks you instead of letting the change through.

Segment overrides are checked too, and named in the explanation.

**Why a hook and not just a warning.** We ran Claude Code with only Flagsmith's
MCP server connected and asked it to set the discount to 12.5 in Production.
The flag's description in Flagsmith said, in so many words, that a decimal is
stored as text and `pricing.py` would then read 0. Claude read that
description, made the change anyway, and only *afterwards* explained that
pricing would now apply no discount. With the gate installed, the same request
was stopped before it reached Flagsmith. Claude told the person why, and offered
12 or 13:

```
CALL update_environment_feature_state {"id__path": 23, "feature_state_value": 12.5, ...}
  ✗ PreToolUse hook: Blocked by Flagsweep: Flagsmith would store the text "12.5" ...
    ✗ pricing/pricing.py:14  get_integer_value() ... returns the default 0 instead, without an error.
    Values that work: 12 or 13.  Nothing was sent to Flagsmith.
```

The tool was on Claude Code's allow list, so the permission prompt would not
have caught it. The gate did.

## Use it on your project

```sh
npm install && npm run build && npm link   # until it's published to npm

export FLAGSMITH_API_URL=https://flagsmith.example.com/api/v1
export FLAGSMITH_API_KEY=...        # organisation master API key
export FLAGSMITH_PROJECT_ID=12

flagsweep audit
flagsweep clean old_checkout --write
flagsweep scan --push
flagsweep archive old_checkout
```

Optional `flagsweep.config.json` (keys are refused here, so they stay out of git):

```json
{
  "project": 12,
  "ignoreEnvironments": ["Sandbox"],
  "staleDays": 45,
  "threshold": 0.95,
  "exclude": ["legacy/"]
}
```

### In CI

[`action.yml`](../action.yml) runs the audit on every pull request, comments the
report (and keeps updating the same comment), fails the check on broken flag
reads, and sends code references to Flagsmith on the default branch. Example
workflow: [examples/github/flagsweep.yml](../examples/github/flagsweep.yml).

### The flag-removal bot

With `mode: sweep`, typically run on a weekly schedule, the same Action opens
**one pull request that removes every finished flag**
([example workflow](../examples/github/flagsweep-sweep.yml)):

- **Stale flags** are removed so that every user keeps exactly what they get
  today. **Concluded experiments** ship the winning variant to everyone.
- **Each flag's evidence is in the description:** the same value everywhere and
  for how long, the experiment's chance to win, and the files changed, with
  diffs.
- **A flag is removed only if every read of it can be rewritten**, because a
  half-removed flag is worse than one left alone. Flags with mismatches,
  blockers or reads it can't rewrite are listed under "Not removed", with the
  reason.
- **It reuses one branch,** so there's only ever one such pull request open.
  `sweep-limit` (default 10) keeps it reviewable.
- **The bot stops at the pull request:** merging it is the approval. Nothing
  changes in Flagsmith until you archive the flags after the deploy, and
  `flagsweep archive` refuses while a flag is still being evaluated.

Locally, `flagsweep sweep` shows the same plan; `--write` applies it.

## What we found in Flagsmith along the way

Testing against a live instance turned up behaviour worth knowing:

- **Completing an experiment can leave its variant live (Flagsmith 2.294.0).**
  We completed experiments on `buy_button` with the decision "control". The
  experiments showed as completed, but the rollout's segment override
  (`experiment-N-rollout`) stayed: **187 of 400 identities were still served
  "Buy now"** through the official SDK. We reproduced it on a fresh flag: start,
  complete with "control", and the 50% split is still live. Starting the next
  experiment on the flag removes it. `flagsweep audit` now reports it as an
  error, naming the override to remove. It reads `experiment_rollout` from each
  completed experiment's own endpoint, because the experiment list leaves that
  field out.

- `GET /environments/{key}/featurestates/` leaves out segment overrides;
  `GET /features/featurestates/?environment=<id>` includes them.
- Local Experimentation needs a warehouse connection with
  `{"source": "flagsmith_database"}`; the event endpoint 404s without it.
- Master API keys can't create projects; the free plan allows one project per
  organisation, self-hosted too.
- Flagsmith stores only strings, integers and booleans; a decimal typed in the
  dashboard becomes a string, so OpenFeature's `get_float_value()` can never
  return a Flagsmith value with Flagsmith's provider.
- Change requests (approval before a change goes live) and the stale-flag
  logic live in the separate `workflows_logic` package, not the open-source
  image.
- Webhook URLs on private addresses are refused (SSRF protection) unless
  allowed with `SSRF_ALLOWED_HOSTS`.
- `last_modified_in_any_environment` is `null` without feature versioning v2,
  and the audit log stayed empty in our tests, so Flagsweep dates changes from
  feature-state timestamps, which every setup has.

## Limits

- OpenFeature `get*Details()` / `useFlag()` reads (which return a details
  object) are not followed yet; the `get*Value()` reads and value hooks are.
- The Python codemod keeps a local variable whose value came from a call (for
  example `client = get_openfeature_client()`), even if the flag read was its
  only use: the call may have side effects.
- Projects using Edge identities keep identity overrides outside the core API;
  Flagsweep warns that it can't check them.
- `unused` means unused *in this repository*. If other services read the flag,
  check them before archiving (`archive` warns, and the flag can be unarchived).
- Mismatch checks cover what the code compares and the type an OpenFeature
  read asks for. Arithmetic on a value (`price * rate`) isn't checked.
- Reads whose flag name is only known at runtime are listed, never guessed.
  While any exist, flags with no static reads are "unverified", not "unused".

## Development

```sh
npm test          # 252 tests: scanners, the SDK model against measured results, mismatches, the guard, classifier, experiments, both codemods
npm run typecheck
npm run test:e2e  # end to end against a real self-hosted Flagsmith in Docker (needs Docker)
```

`test:e2e` starts its own Flagsmith (compose project `flagsweep-e2e`, port
8020, separate from the demo), creates an admin and seeds the demo project
fresh, then runs the built CLI as a user would: `audit`, `check`, `describe`,
`scan --push`, `audit --tag`, `clean --write`, `doctor` and the MCP server against the live instance, and
the guard catching a real signed webhook, rolling the change back, and
removing its webhooks. Credentials are generated into the system temp folder,
never the repository. `docker compose -p flagsweep-e2e down -v` removes it.

Design notes: [docs/DESIGN.md](DESIGN.md).
