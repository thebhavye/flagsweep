# Agent skills

## flagsmith-prove-it-works

An A/B test on a Flagsmith flag, end to end, with the
[Flagsmith CLI](https://github.com/Flagsmith/flagsmith-cli):
1. Check the code will measure it: every read that shows a variant records an
   exposure, and the conversion event is sent.
2. Create the keyed variants, the metric and the experiment.
3. Read the results, with a sample-ratio check.
4. Ship the winner.
5. Verify that every user gets it.

It stops for a person before starting the experiment and before shipping.

Install it for Claude Code in a project:

```sh
mkdir -p .claude/skills && cp -r skills/flagsmith-prove-it-works .claude/skills/
```

Needs the `flagsmith` CLI on the path, logged in (`flagsmith login`) or with
`FLAGSMITH_API_KEY`. Then ask: *"Set up an A/B test on `<flag>` measured by
`<event>` and ship the winner."*

[DEMO.md](flagsmith-prove-it-works/DEMO.md) has a recorded run against a
self-hosted Flagsmith: 16 turns, 9.4k output tokens, $0.38. It also lists what
it found along the way, including three ways an experiment can end with users
still split.
