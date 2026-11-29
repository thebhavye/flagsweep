# Flagsweep

[![CI](https://github.com/thebhavye/flagsweep/actions/workflows/ci.yml/badge.svg)](https://github.com/thebhavye/flagsweep/actions/workflows/ci.yml)

Keeps your code and your Flagsmith flags in agreement.

Flagsmith knows what each flag serves. Your code knows what it expects. Nothing
checks one against the other, so this ships without an error anywhere:

```python
discount = client.get_integer_value("discount_percent", 0, ctx)   # pricing.py
```

Someone sets `discount_percent` to `12.5` in the dashboard. Flagsmith has no
decimal type, so it stores the text `"12.5"`. The Python provider returns the
default, `0`, while the React banner shows 12.5% off. Customers see a discount
and pay full price.

Flagsweep reads the code (JS/TS, Vue, Svelte, Python; Flagsmith SDKs and
OpenFeature), reads Flagsmith, and tells you where they disagree, before the
change is saved, when it is saved, and in CI.

| Track | Where | See it |
|---|---|---|
| Experimentation | [An A/B test that picked the wrong winner](#an-ab-test-that-picked-the-wrong-winner) | `flagsweep results <flag> --env Production` |
| AI agents and flags | [AI assistants](#ai-assistants) | Claude Code tries to set 12.5; the gate blocks it (below) |
| Self-hosted Flagsmith | [Try it](#try-it) | `npm run demo`: Flagsmith in Docker, the guard on its webhooks |
| Agent skill on the Flagsmith CLI | [Agent skill](#agent-skill-prove-it-works) | A whole experiment in 16 turns, 9.4k output tokens |

An AI assistant asks the Flagsmith CLI to set 12.5. Before it runs, the gate
answers:

```text
Blocked by Flagsweep: Flagsmith would store the text "12.5", and that breaks
the code that reads "discount_percent".
  ✗ pricing/pricing.py:14  get_integer_value() asks for an integer, but
    Flagsmith serves the string "12.5". In Production, every call returns the
    default 0 instead, without an error.
  ✗ src/discount-banner.tsx:5  For "12.5" in Production, pricing/pricing.py:14
    gets 0 but src/discount-banner.tsx:5 gets 12.5.
12.5 isn't a whole number, so the CLI stores it as text.
Values that work: 12 or 13. For example: flagsmith flag update discount_percent --value 12
Nothing was sent to Flagsmith.
```

## Try it

Needs Docker and Node 20+.

```sh
npm install
npm run demo
```

Starts a self-hosted Flagsmith, seeds a demo shop, then plays the story. Someone
saves `12.5`, the guard catches it from Flagsmith's webhook in seconds, names
both broken reads and rolls it back. An AI assistant asking for the same change
is refused.

The first run takes 10–20 minutes, almost all of it Docker pulling Flagsmith
(about 1 GB) and Flagsmith setting up its database. Re-runs skip what's done.
At the end it prints the dashboard address (<http://localhost:8000>), the file
with the login, and commands to try. Port 8000 taken?
`FLAGSMITH_PORT=8040 npm run demo`.

## What's in it

| | |
|---|---|
| `flagsweep audit` | Every flag, classified: live, stale, missing, experiment with a winner, and every place the code and Flagsmith disagree. `--fail-on error` for CI. |
| `flagsweep check discount_percent 12.5 --env Production` | Would this value break the code? Run it before you save. |
| `flagsweep guard --revert` | Listens to Flagsmith's webhooks. A change that breaks the code is explained and rolled back. |
| `flagsweep dash` | Terminal dashboard: every flag across environments. Toggle or edit; each change is checked against the code before you confirm. |
| `flagsweep panel` | The same in a web page, for people who'd rather not use a terminal: flip flags or edit values, each change checked against the code before you confirm. Local only. |
| `flagsweep init my-app` | Starter: an Express app with Flagsmith wired in, with helpers that record experiment exposures, example flags (`--create-flags` adds them to Flagsmith), the CI checks and MCP config. |
| `flagsweep user <id> --env Production` | What one user gets, why (default, segment, override, experiment), and what each read does with it. |
| `flagsweep rollout <flag> 5 --env Production` | Gradual rollout, one step at a time: 5 → 25 → 50 → 100, `0` rolls back. |
| `flagsweep review --base main` | PR review: risky changes (money, sign-in, deleting data, outside services) shipping without a flag, with the flagged version written for you: new code behind a new flag, old code as the fallback. `--write` applies it. |
| `flagsweep results <flag> --env Production` | An experiment on one page: hypothesis, split, whether the numbers can be trusted (sample ratio, exposures in the code), each variant's users, conversions, lift and chance to win, and the decision. `--refresh` recalculates first, `--out` writes Markdown. |
| `flagsweep ship <flag> --env Production` | Ship an experiment's winner after you approve. It decides the winner from Flagsmith's results, refuses if the code doesn't record every exposure, sets it for everyone, and checks real evaluations. |
| `flagsweep clean <flag>` / `sweep` | Remove finished flags from the code, keeping what users get today. Concluded experiments ship the winner. |
| `flagsweep mcp` | The same, as tools for an AI assistant. Changes are plan → you approve → apply. |
| `flagsweep gate --install` | Claude Code hook in front of Flagsmith's own MCP server and CLI: blocks a flag change that would break the code. |
| `flagsweep doctor` | Checks the setup, including whether Flagsmith can reach the guard. |
| [VS Code extension](vscode) | Live values above every flag read; broken reads underlined. |
| [GitHub Action](action.yml) | Comments on pull requests with the audit and the review; with `mode: sweep`, opens a PR that removes finished flags. |

How long these take on the demo, next to doing them by hand: [docs/time-saved.md](docs/time-saved.md).

## Setup on your project

```sh
git clone https://github.com/thebhavye/flagsweep && cd flagsweep
npm install && npm run build && npm link      # puts `flagsweep` on your PATH

export FLAGSMITH_API_URL=https://flagsmith.example.com/api/v1   # self-hosted, or https://api.flagsmith.com/api/v1
export FLAGSMITH_API_KEY=...                                    # an organisation API key
export FLAGSMITH_PROJECT_ID=12

flagsweep doctor /path/to/your/app      # checks the connection, the code and the webhooks
flagsweep audit /path/to/your/app       # every flag, and where the code and Flagsmith disagree
```

Several repositories can be checked as one code base: `flagsweep audit ./web ./api`.
For CI, add the [GitHub Action](examples/github/flagsweep.yml). For an AI
assistant, run `flagsweep mcp-config . --write`. For the guard on a self-hosted
Flagsmith, set `SSRF_ALLOWED_HOSTS` so Flagsmith may call it; `doctor --webhook-url`
tells you what to set.

## How it uses Flagsmith

| Flagsmith | What Flagsweep does with it |
|---|---|
| **Management API**: projects, environments, features, feature states, segment and identity overrides | Reads what every environment serves, and compares it with every read in the code |
| **Experimentation**: experiments, metrics, results, rollouts | Plans experiments that will measure correctly, reads results, ships winners, and detects rollouts left live |
| **Webhooks** (`FLAG_UPDATED`, signed) | The guard checks every saved change against the code and rolls back breaking ones |
| **SDK API** (transient identities) | Explains what one user gets, and verifies a rollout on real evaluations |
| **Segments** (percentage split) | Gradual rollouts: 5 → 25 → 50 → 100, and rollback |
| **Flag analytics** (evaluation counts) | Evidence that a flag is still used before archiving it |
| **Code references**, **tags**, **descriptions** | Shows Flagsmith where each flag is read, tags stale flags, and writes what the code needs into each flag's description |
| **Official SDKs** (Node, browser, React, Python, OpenFeature providers) | Models how each one reads a value. The differences were measured against the real providers. |
| **Official MCP server** and **CLI** | The gate checks the official server's changes; the agent skill runs on the CLI |
| **Self-hosted Flagsmith** (Docker Compose) | Everything here runs against it; `npm run demo` starts one |

## What it catches

- **Type mismatches.** A typed read of a value Flagsmith stores differently:
  decimals, numbers sent as text, booleans as strings. Each SDK and OpenFeature
  provider handles these differently, and the differences were measured against
  the real providers ([sdk-matrix.json](test/fixtures/flagsmith/sdk-matrix.json)).
- **Comparisons that can't match.** `tier == "Express"` when Flagsmith serves
  `"express"`.
- **Flags the code reads that don't exist** (`serch_v2`): always off.
- **Experiment reads that record no exposure.** Those users are left out of the
  results. See below.
- **SDK setup that stops an experiment measuring.** A Node or Python client
  without `enableEvents` (experiment calls then throw); a self-hosted setup with
  no events URL, so every exposure and conversion goes to Flagsmith Cloud and
  the experiment counts nobody; an identity made up on each request
  (`randomUUID()`), so returning visitors switch variants.
- **Experiments still serving their variant after being completed.** This is a
  Flagsmith bug; see below.
- **Finished flags:** the same value for everyone and unchanged, or an experiment
  with a clear winner.

## On real code

Run on Flagsmith's own frontend (`github.com/Flagsmith/flagsmith`), Flagsweep
found **114 flag reads of 48 flags** in 7.5 s. Only 22 are direct SDK calls; the
rest go through the app's own helpers, and it found all four of them
automatically. One command wrote the diff that removes a flag: four reads across
two files. Details and how to reproduce:
[docs/REAL-WORLD.md](docs/REAL-WORLD.md).

## An A/B test that picked the wrong winner

[`examples/shop`](examples/shop) is a small shop testing "Checkout" vs "Buy
now" with Flagsmith Experimentation. I ran it twice with 3,000 simulated
shoppers each. The only difference between the runs is one line on the cart
page.

| | Shoppers counted | "Buy now", purchases | Chance to win |
|---|---|---|---|
| Cart page as written | 1,772 of 3,000 | +36.7% | 97.4% |
| Cart page fixed | 3,000 of 3,000 | −10.1% | 8.6% |
| True effect (set in the simulator) | | −1.7% | |

The cart page showed the button with `getFeatureValue()`, which records no
exposure. Returning shoppers land on the cart, so the experiment never saw them,
and it reported new shoppers' preference as everyone's. `flagsweep audit` flagged
that line before the first shopper arrived.

Flagsmith's own dashboard for the two runs:

| Cart page as written: "rolling out buy_now" | Cart page fixed: "Control is the winner" |
|---|---|
| ![Run 1 in Flagsmith: 99% winner probability for buy_now, 1,772 users enrolled](docs/screenshots/flagsmith-run1-cart-as-written.jpg) | ![Run 2 in Flagsmith: control is the winner, 3,000 users enrolled](docs/screenshots/flagsmith-run2-cart-fixed.jpg) |

Full write-up:
[RESULTS.md](examples/shop/experiment/RESULTS.md). A third run with real visitors
is live: [`go-live.ps1`](examples/shop/go-live.ps1).

`plan_experiment` (MCP) runs these checks before creating an experiment. Every
read that shows the variant must record an exposure, every variant value must be
handled, and every metric event must be sent.

## AI assistants

```sh
npx flagsweep mcp-config . --write    # writes .mcp.json; no keys in it
```

The assistant can audit, explain a flag, a user or an experiment's results, check a value, plan a value
change, plan a cleanup, plan an experiment, or plan a rollout step. Each `apply_*`
tool asks you first, through the client's approval prompt, which the model can't
answer for you. Plans are re-checked against Flagsmith and the code before they
run. `--read-only` leaves the apply tools out.

Flagsmith's own MCP server will store whatever it's sent. `flagsweep gate
--install` adds a Claude Code hook that checks its flag-changing calls against
the code and blocks the ones that would break it. Tested live: an assistant sent
`12.5` despite a warning in the flag's description; the hook stopped it and
suggested 12 or 13.

The same hook reads shell commands, so an agent using the Flagsmith CLI gets the
same check: `flagsmith flag update discount_percent --value 12.5` is blocked with
"12.5 isn't a whole number, so the CLI stores it as text" and the command that
works (`--value 12`). Other shell commands hit a light entry that exits without loading the checker.

## Agent skill: prove it works

[`skills/flagsmith-prove-it-works`](skills/flagsmith-prove-it-works) takes a
coding agent through a whole experiment with the official Flagsmith CLI. It uses
nothing from Flagsweep; it runs on the CLI, the CLI's `api` command and a
bundled `check.sh` (one `git grep` pass over the code):
1. Checks that the code records exposures and sends the conversion event, and
   fixes the code if not.
2. Creates keyed variants, the metric and the experiment.
3. Reads the results, with a sample-ratio check.
4. Ships the winner.
5. Verifies that every user gets it.

It stops for a person before the experiment starts and before the winner ships;
nothing is written to Flagsmith before the first yes.

A recorded run ([DEMO.md](skills/flagsmith-prove-it-works/DEMO.md)): the agent
found and fixed the cart page's missing exposure, ran the experiment, flagged
that the traffic looked simulated, and after approval shipped `buy_now` and
confirmed 20 of 20 users got it. That took 16 turns and 9.4k output tokens, for
$0.38. Every Flagsmith step after the code check returned about 2,100
characters of output. Until it's used, the skill costs about 100 tokens of
context (its description); when it is, SKILL.md adds about 1.9k.

## Found in Flagsmith along the way

- **Completing an experiment can leave its variant live** (2.294.0). After
  "complete with control", the experiment's segment override stays, and 187 of
  400 identities still got the variant. `flagsweep audit` reports it.
- **Two OpenFeature provider bugs**, with patches that pass each project's test
  suite: the Python provider's `get_float_value` never works, and the Node
  provider's `parseFloat("1,000")` returns `1`. See [docs/upstream](docs/upstream).
- **Completing an experiment with a winning variant left the default on the control** (2.294.0): the winner's weight stayed at 0, and the leftover override can't be edited or deleted. The agent skill sets both before completing.
- Percentage-split segments need `property: "$.identity.key"`. Leaving it out
  returns a 500; a blank one gets a 400.

## Development

```sh
npm test              # 308 unit tests
npm run test:e2e      # 18 end-to-end tests against a Flagsmith in Docker (both run in CI on every push)
npm run build
```

More detail on every command and check: [docs/REFERENCE.md](docs/REFERENCE.md).
Real-world runs on open-source codebases: [docs/REAL-WORLD.md](docs/REAL-WORLD.md).

MIT licensed.
