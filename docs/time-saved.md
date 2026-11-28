# What it saves

The same jobs, done by hand and with Flagsweep. Times are measured on the demo
project (self-hosted Flagsmith 2.294.0 in Docker, two environments, 13 flags,
two small apps). "By hand" lists the steps; it isn't timed, since that depends on
who's doing it.

| Job | By hand | With Flagsweep | Measured |
|---|---|---|---|
| Find flags where the code and Flagsmith disagree | For each flag: search every repo for its name, read each call to see the type and default it expects, open the flag in each environment, compare every segment and identity override and experiment variant. 13 flags × 2 environments. | `flagsweep audit` | 12.2 s |
| Is this value safe to set? | Search for the flag, read each call, know that Flagsmith stores `12.5` as text and that `get_integer_value` then returns its default. | `flagsweep check <flag> <value>`, or the gate does it before an agent's change goes out | 10.2 s |
| How is the experiment doing? Can I trust it? | Open the experiment in the dashboard, refresh results, check SRM, then search the code for reads that skip `getExperimentFlag()`. | `flagsweep results <flag> --env Production` | 5.7 s |
| Why does this customer see X? | Find the identity, check identity overrides, each segment's rules against their traits, the experiment's split, then which code reads which flag. | `flagsweep user <id> --env Production` | 10.0 s |
| Ship an experiment's winner so every user gets it | Patch the rollout, set the default weights, complete the experiment, then evaluate users to check. Skipping a step leaves users on the loser (see the README's "Found in Flagsmith"). | `flagsweep ship <flag> --env Production` (asks first) | 30 of 30 users checked |
| Run a whole experiment with an agent | Check the code records exposures and the event, create keyed variants, the metric and the experiment, read the results, ship in the right order, verify. | The `flagsmith-prove-it-works` skill: four messages from a person, two of them approvals | 16 turns, 9.4k output tokens, $0.38 |

What the commands catch that a hand check usually misses, all seen on the demo:

- A cart page reading the experiment flag with `getValue()`: no exposure, so every
  cart visitor is left out of the results.
- An assistant setting `12.5` on an integer flag through Flagsmith's own MCP server.
- After "complete experiment", 187 of 400 users still getting the losing variant.
