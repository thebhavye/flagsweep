# Flagsweep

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
| `flagsweep ship <flag> --env Production` | Ship an experiment's winner after you approve. It decides the winner from Flagsmith's results, refuses if the code doesn't record every exposure, sets it for everyone, and checks real evaluations. |
| `flagsweep clean <flag>` / `sweep` | Remove finished flags from the code, keeping what users get today. Concluded experiments ship the winner. |
| `flagsweep mcp` | The same, as tools for an AI assistant. Changes are plan → you approve → apply. |
| `flagsweep gate --install` | Claude Code hook in front of Flagsmith's own MCP server: blocks a flag change that would break the code. |
| `flagsweep doctor` | Checks the setup, including whether Flagsmith can reach the guard. |
| [VS Code extension](vscode) | Live values above every flag read; broken reads underlined. |
| [GitHub Action](action.yml) | Comments on pull requests with the audit and the review; with `mode: sweep`, opens a PR that removes finished flags. |

Connection: `FLAGSMITH_API_URL`, `FLAGSMITH_API_KEY` (organisation key) and
`FLAGSMITH_PROJECT_ID`. Several repositories can be checked as one code base:
`flagsweep audit ./web ./api`.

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
that line before the first shopper arrived. Full write-up:
[RESULTS.md](examples/shop/experiment/RESULTS.md). A third run with real visitors
is live: [`go-live.ps1`](examples/shop/go-live.ps1).

`plan_experiment` (MCP) runs these checks before creating an experiment. Every
read that shows the variant must record an exposure, every variant value must be
handled, and every metric event must be sent.

## AI assistants

```sh
npx flagsweep mcp-config . --write    # writes .mcp.json; no keys in it
```

The assistant can audit, explain a flag or a user, check a value, plan a value
change, plan a cleanup, plan an experiment, or plan a rollout step. Each `apply_*`
tool asks you first, through the client's approval prompt, which the model can't
answer for you. Plans are re-checked against Flagsmith and the code before they
run. `--read-only` leaves the apply tools out.

Flagsmith's own MCP server will store whatever it's sent. `flagsweep gate
--install` adds a Claude Code hook that checks its flag-changing calls against
the code and blocks the ones that would break it. Tested live: an assistant sent
`12.5` despite a warning in the flag's description; the hook stopped it and
suggested 12 or 13.

## Agent skill: prove it works

[`skills/flagsmith-prove-it-works`](skills/flagsmith-prove-it-works) takes a
coding agent through a whole experiment with the official Flagsmith CLI. It uses
nothing from Flagsweep; it runs on the CLI, `git grep` and the CLI's `api`
command:
1. Checks that the code records exposures and sends the conversion event, and
   fixes the code if not.
2. Creates keyed variants, the metric and the experiment.
3. Reads the results, with a sample-ratio check.
4. Ships the winner.
5. Verifies that every user gets it.

It stops for a person before the experiment starts and before the winner ships.

A recorded run ([DEMO.md](skills/flagsmith-prove-it-works/DEMO.md)): the agent
found and fixed the cart page's missing exposure, ran the experiment, flagged
that the traffic looked simulated, and after approval shipped `buy_now` and
confirmed 20 of 20 users got it. That took 25 turns and 11k output tokens, for
$0.40. Every Flagsmith step after the code check returned about 2,500
characters of output.

## Found in Flagsmith along the way

- **Completing an experiment can leave its variant live** (2.294.0). After
  "complete with control", the experiment's segment override stays, and 187 of
  400 identities still got the variant. `flagsweep audit` reports it.
- **Two OpenFeature provider bugs**, with patches that pass each project's test
  suite: the Python provider's `get_float_value` never works, and the Node
  provider's `parseFloat("1,000")` returns `1`. See [docs/upstream](docs/upstream).
- **Completing an experiment with a winning variant left the default on the control** (2.294.0): the winner's weight stayed at 0, and the leftover override can't be edited or deleted. The agent skill sets both before completing.
- Percentage-split segments need `property: "$.identity.key"`. A blank property
  returns a 500.

## Development

```sh
npm test              # 286 unit tests
npm run test:e2e      # 12 end-to-end tests against a Flagsmith in Docker
npm run build
```

More detail on every command and check: [docs/REFERENCE.md](docs/REFERENCE.md).
Real-world runs on open-source codebases: [docs/REAL-WORLD.md](docs/REAL-WORLD.md).

MIT licensed.
