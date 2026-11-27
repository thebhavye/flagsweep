# Demo run

Claude Code 2.1.330 (Claude Sonnet 5.5) with this skill, against a self-hosted
Flagsmith 2.294.0 and the official Flagsmith CLI v2.0.0, on a copy of the
[Lumen shop](../../examples/shop) whose cart page shows the button without
recording an exposure. The run was four messages from a person; two of them
were approvals.

| Phase | The person said | What the agent did | Turns | Output tokens | Tool output |
|---|---|---|---|---|---|
| 1 | "Set up an A/B test on `checkout_cta` … measured by `buy_click`." | Ran `check.sh`: `pages/cart.mjs` reads the flag with `getFeatureValue()` (no exposure). **Fixed it** and reran the check until `ready`. Noticed a running experiment on another flag asks the same question and flagged it. Proposed the experiment and **stopped for approval**. Changed nothing in Flagsmith. | 9 | 4,521 | 27.3k chars (mostly reading the code) |
| 2 | "Yes, go ahead." | Created the flag and the keyed variant, reused the existing `buy_click` metric, created and started experiment #18, and checked both values are served. | 3 | 1,816 | 0.8k chars |
| 3 | "Is there a clear winner?" | Read the results: 18.6% → 27.4% clicks, +47.4%, over 99.9% chance to win. Checked the split by hand (Flagsmith gave no SRM value): p ≈ 0.33. **Pointed out that 2,000 users in 3 minutes looks simulated**, and recommended not shipping on it. Stopped for approval. | 2 | 1,408 | 0.4k chars |
| 4 | "It was simulated; I approve." | Set the experiment's rollout and the default to `buy_now`, completed the experiment, and **verified that 20 of 20 identities get `buy_now`**. Left a record of the decision. | 2 | 1,694 | 0.9k chars |
| **Total** | | | **16** | **9,439** | |

- **Input:** 32 new tokens, plus about 51k written to and 838k read from the
  prompt cache (the conversation re-read each turn).
- **Cost:** $0.38 for the whole run.
- **Checked afterwards, independently:** 30 of 30 new identities got `buy_now`.
- **Every Flagsmith step after the code check** returned about 2,100 characters
  of tool output in total. That's what the `--jq` filters in the skill are for.
- **Before `check.sh`**, the first recorded run took 25 turns and 11,031 output
  tokens ($0.40), 16 turns of them reading the code by hand.

## Found while building it

Each of these was hit on a live instance and is handled in the skill:

- `feature create --variants` drops each variant's `key`. A variant without a
  key records no exposures, so an experiment on it counts nobody. The skill
  adds variants through `flagsmith api … mv-options/` with an explicit key.
- `feature variant add` on an on/off flag, and `feature variant update`,
  returned 500s on 2.294.0.
- Completing an experiment with `rollout_decision=variant` did not change the
  environment default (the winner stayed at 0%), and left the experiment's
  segment override serving a 50/50 split. That override can't be edited or
  deleted afterwards ("change this one through experiment instead"), and
  deleting the experiment didn't remove it either. The skill sets the
  experiment's rollout and the default to the winner *before* completing, then
  verifies with `flagsmith eval`.
- `flagsmith eval` takes the SDK host alone (`--sdk-api-url https://host`). It
  adds `/api/v1/` itself.
