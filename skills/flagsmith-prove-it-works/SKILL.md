---
name: flagsmith-prove-it-works
description: Run an A/B test on a Flagsmith flag end to end with the Flagsmith CLI, then roll the winner out to everyone. Checks the code will actually measure it (exposures, conversion events), creates the variants, metric and experiment, reads the results, ships the winner after a person approves, and verifies every user gets it. Use when asked to A/B test, experiment on, or prove a change with Flagsmith.
---

# Prove it works: an experiment, then the winner for everyone

Production changes happen at two points, each **after the person says yes**:
starting the experiment (step 4) and shipping the winner (step 6). Everything
else only reads. If `.claude/settings.json` has no `flagsweep-gate` hook, offer
once: `npx flagsweep gate --install` blocks any `flagsmith flag update` that would
break code reading the flag, even one this skill didn't plan.

Keep it small:
- Every `flagsmith` call below uses `--jq` to fetch only what the next step needs.
  Never print whole lists or API responses.
- Put each step's commands in one shell call.
- Read code through `git grep` context lines. Open a file only to edit it.

## 0. Context

```sh
flagsmith config --jq '{project: .project.value, api: .apiUrl.value}'
flagsmith environment list --jq '[.[] | {name, api_key}]'
export FLAGSMITH_ENVIRONMENT=<api_key of the environment>    # e.g. Production
E=$FLAGSMITH_ENVIRONMENT; P=<project id>
```

Self-hosted: `FLAGSMITH_API_URL=https://host` and the key in
`FLAGSMITH_API_KEY_<host>` (see `flagsmith config`). For `eval`, the SDK address
is the host alone: `--sdk-api-url https://host`.

## 1. Will the code measure it? (read-only)

Flagsmith counts a user in an experiment only after an **exposure** event, and
counts only conversions after it. One call checks every read of the flag and the
conversion event:

```sh
sh .claude/skills/flagsmith-prove-it-works/check.sh <flag> <event>   # path to this skill's folder
```

It also checks the SDK setup: events turned on, events sent to a self-hosted
instance rather than Flagsmith Cloud, and a stored (not random) identity. Fix
each `FIX` line, open a `?` line only if it shows the variant to a user, and
rerun until it says `verdict: ready`. What counts (full table: [reference.md](reference.md)):

- **Records one:** `getExperimentFlag()` (Node, browser), `useExperiment()`
  (React), `get_experiment_flag()` (Python), `trackExposureEvent()`, or an
  OpenFeature client with `FlagsmithExposureHook`.
- **Doesn't:** `getValue`, `getFeatureValue`, `hasFeature`, `isFeatureEnabled`,
  `get_feature_value`, and OpenFeature `get*Value` without the hook.

**A read that doesn't record one leaves everyone who sees the variant there out of
the results, and can make a loser look like a winner.** Change it to the recording
call before going on.

Each variant's value must be one the code handles (`=== 'start_free'`); a value
the code never checks gives its users the control. Code changes must be merged
**and deployed** before step 4.

## 2. The flag and its keyed variants

Steps 2 and 3 first only read. The writes in them (marked `# write`) run **after
step 4's yes**, in one shell call with the experiment.

```sh
flagsmith feature get <flag> --jq '{id, type, variants: [(.variants // [])[] | {id, key, value}]}'
flagsmith feature create <flag> --value <control> --enabled     # write, only if it doesn't exist
```

Every variant needs a **key**: a variant without one records no exposures. Add
variants through the API, which sets the key reliably:

```sh
flagsmith api api/v1/projects/$P/features/<feature id>/mv-options/ \
  -F feature=<feature id> -f type=unicode -f string_value=<value> -f key=<value> \
  -F default_percentage_allocation=0 --jq '{id, key}'      # write
```

(`feature create --variants` drops keys, and `feature variant add|update` can fail
with a 500 on self-hosted 2.29x.) Fix a variant whose key is `null` this way.

## 3. The metric

```sh
flagsmith api api/v1/environments/$E/experiment-metrics/ --jq '[.results[] | {id, event: .definition.event}]'
printf '%s' '{"name":"<event> rate","aggregation":"occurrence","direction":"up","definition":{"version":1,"event":"<event>"}}' \
  | flagsmith api api/v1/environments/$E/experiment-metrics/ -X POST --input - --jq '{id}'   # write, only if missing
```

## 4. Start the experiment: ask first

Show the person, in one short block: flag, environment, control, variants and
split, metric, hypothesis, the step 1 findings, and what steps 2 and 3 will
create. **Wait for a yes.** Then run those writes and:

```sh
printf '%s' '{"feature":<id>,"name":"<name>","hypothesis":"<hypothesis>",
 "metrics":[{"metric":<metric id>,"expected_direction":"increase"}],
 "experiment_rollout":{"enabled":true,"rollout_percentage":100,
  "feature_state_value":{"type":"string","value":"<control>"},
  "multivariate_feature_state_values":[{"multivariate_feature_option":<variant id>,"percentage_allocation":50}]}}' \
 | flagsmith api api/v1/environments/$E/experiments/ -X POST --input - --jq '{id, status}'
flagsmith api api/v1/environments/$E/experiments/<x>/start/ -X POST --jq '{status}'
```

Only one experiment per flag can be open: if one is, report it and stop.

## 5. Read the results

```sh
X=api/v1/environments/$E/experiments/<x>
flagsmith api $X/results/refresh/ -X POST -i | head -1          # at most every 5 minutes
flagsmith api $X/results/ --jq '.results.payload | {srm: .srm_p_value, metrics: [.metrics[] |
  {metric: .metric_id, n: (.variants | map_values(.n)), sum: (.variants | map_values(.sum)),
   lift: .inference[].lift, ci: [.inference[] | .ci_low, .ci_high], win: .inference[].chance_to_win}]}'
```

- **`srm` below 0.001:** users aren't split as configured, often because a read
  records no exposure. Don't decide; go back to step 1.
- **A variant with `n` 0, or every `sum` 0 after 100+ users:** the flag isn't
  read where it renders, or the event isn't firing. Go back to step 1.
- **`ci` spans zero:** not a win yet, whatever `win` says. Say so.
- **A winner:** chance to win 0.95 or more (`win`). At 0.05 or less, control wins.
  In between, keep it running or stop without a winner. Say which, with the
  numbers.

## 6. Ship the winner: ask first

Show the decision and its numbers. **Wait for a yes.** Then, in this order:

```sh
# 1. While it's still running, send everyone in the experiment to the winner (100 for a variant, 0 for control):
printf '%s' '{"enabled":true,"rollout_percentage":100,"feature_state_value":{"type":"string","value":"<control>"},
 "multivariate_feature_state_values":[{"multivariate_feature_option":<variant id>,"percentage_allocation":100}]}' \
 | flagsmith api $X/rollout/ -X PATCH --input - --jq '{status}'
# 2. The environment default: everyone outside the experiment.
flagsmith flag update <flag> --weight <winning key>=100 --yes     # control won: --weight <key>=0
# 3. Close it.
flagsmith api $X/complete/ -X POST -f rollout_decision=variant -F rollout_variant=<variant id> --jq '{status}'
```

Steps 1 and 2 matter: on some versions "complete" neither applies the decision to
the default nor removes the experiment's segment override, and that override
can't be edited afterwards. Set both first, and every user gets the winner either way.

## 7. Verify (always)

```sh
for i in $(seq 1 20); do flagsmith eval <flag> --identity "verify-$i" --jq .value; done | sort | uniq -c
```

All 20 must get the winner. If not, report what they got and the override
(`flagsmith flag get <flag> --jq '{value, variants, segment_overrides}'`). Don't
claim it's done.

## 8. Leave a trail

Report in a few lines: hypothesis, the numbers (users counted per variant, lift,
chance to win, SRM), the decision, who approved, and what changed. The flag now
serves one value to everyone, so its code branch is dead: suggest removing it
(for example `npx flagsweep clean <flag>`).
