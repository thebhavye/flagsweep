# {{name}}

An Express app with Flagsmith flags wired in, and checks that keep the code and
Flagsmith in agreement.

```sh
cp .env.example .env      # fill in the keys
npm install
npm start                 # http://localhost:3000
```

## Flags

Read flags only through [`src/flags.js`](src/flags.js):

- `isOn(flag, user)`: on or off for this user. Use it for rollouts and kill switches.
- `variant(flag, user)`: which version of an experiment the user is in. It records
  the exposure, so the experiment counts everyone who sees a variant.
- `track(event, user)`: a conversion an experiment measures.

The app comes with two flags, listed in [`flagsmith.flags.json`](flagsmith.flags.json):

| Flag | Kind | Used for |
|---|---|---|
| `new_welcome` | on/off | A rollout: new welcome text |
| `signup_cta` | `sign_up` / `start_free` | An experiment on the call to action, measured by `signup` |

## Shipping a change

```sh
npx flagsweep review --base origin/main               # risky changes without a flag?
npx flagsweep rollout new_welcome 10 --env Production # 10% of users, then up; 0 rolls back
npx flagsweep audit .                                 # does the code agree with Flagsmith?
```

An AI assistant gets the same tools through [`.mcp.json`](.mcp.json):
planning a rollout or an experiment, checking a value, explaining what a user
sees. Every change waits for your approval.

[`.github/workflows/flags.yml`](.github/workflows/flags.yml) runs the checks on
every pull request.
