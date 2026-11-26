# Track 1: one read that picked the wrong winner

**Lumen & Co.** is a small shop (`examples/shop`) testing its buy button with
Flagsmith Experimentation: **"Checkout" (control) vs "Buy now"**, measured by
`buy_click` (fires early in a visit) and `purchase`. It ran twice on a
self-hosted Flagsmith, 3,000 simulated shoppers per run, each one browsing the real pages
over HTTP. The only difference between the runs is one line on the cart page.

## Hypothesis

> Saying **"Buy now"** instead of **"Checkout"** on the buy button makes more shoppers
> click it and buy.

- **Flag:** `buy_button`, a multivariate flag: `checkout` (control) or `buy_now`, 50/50.
- **Primary metric:** `buy_click`, the button clicked. It fires early in a visit.
- **Secondary metric:** `purchase`, an order placed.
- **Events:** both are sent by the shop with `flagsmith.trackEvent()`. Exposures
  are recorded by `getExperimentFlag()`.

## The result

![Measured lift of "Buy now" on clicks in each run, with the 95% range, against the true effect](lift.svg)

| | Shoppers Flagsmith counted | "Buy now": clicks | "Buy now": purchases | Chance to win (purchases) | Decision |
|---|---|---|---|---|---|
| Run 1: cart page as written | 1,772 of 3,000 | +27.4% | +36.7% | 97.4% | **Ship "Buy now"** |
| Run 2: cart page fixed | 3,000 of 3,000 | −6.0% | −10.1% | 8.6% | No clear winner |
| **Truth**, set in the simulator | all | −1.7% | −1.7% | | Keep "Checkout" |

With the cart page as written, Flagsmith reported "Buy now" +36.7% on purchases
with a 97.4% chance to win: ship it. **It's the wrong answer.** With the
cart page fixed, the same experiment reports −10.1%, and the chance to win drops to 8.6%.

This isn't bad luck. Flagsmith's 95% range for the click lift is +5.9% to +49.0% in run 1, which doesn't include the true −1.7%: that's bias. In run 2 it's −15.1% to +3.2%, which includes it. Run 2 is noisy at this size, but it's honest.

## Why

Flagsmith counts a shopper in an experiment only once the app records an
*exposure* for them, and counts only conversions after it. The product page
shows the button with `getExperimentFlag()`, which records one. The cart page
showed the same button with `getIdentityFlags().getFeatureValue()`, which
doesn't. So everyone who saw the button on the cart page was invisible to the experiment:

```js
// pages/cart.mjs, run 1
const flags = await flagsmith.getIdentityFlags(shopper);
const label = flags.getFeatureValue('buy_button');

// run 2
const label = (await flagsmith.getExperimentFlag('buy_button', shopper)).value;
```

In this shop, the cart page is where **returning shoppers** land, from a
"you left something in your cart" email. They behave differently from new
shoppers, and the simulator says so up front:

| Shoppers | Share | Click "Checkout" | Click "Buy now" |
|---|---|---|---|
| New, land on the product page | 60% | 20% | 27% |
| Returning, land on the cart page | 40% | 60% | 48% |

Half of those who click place the order. "Buy now" helps new shoppers and
rushes returning ones, who want to review the order. Across everyone it loses
slightly (36.0% → 35.4% click). Run 1 measured new shoppers only
(Flagsmith counted 1,772 of 3,000), so it reported their effect as everyone's.
Run 2 counted 3,000 of 3,000.

## Flagsweep caught it before any traffic

With run 1's experiment started and no shopper yet, `flagsweep audit` on the shop said:

> ✗ `pages/cart.mjs:7` Shows this flag's variant with getFeatureValue(), which records no exposure. Flagsmith counts only exposed users, so everyone who sees the variant here is left out of experiment "Buy button copy: Run 1: the shop as written": their conversions never reach the results.

The same check runs on every pull request (the GitHub Action), and in an
assistant (`flagsweep mcp`, `audit` and `explain_flag`).

## Reproduce it

```sh
npm run demo -- --setup-only                   # self-hosted Flagsmith, seeded
cd examples/shop && npm install && cd ../..
set -a; . infra/demo.env; set +a
node examples/shop/experiment/run.mjs 3000     # both runs, about 10–15 minutes
node examples/shop/experiment/report.mjs       # this write-up, from results.json
```

`node examples/shop/server.mjs` (with `FLAGSMITH_ENVIRONMENT_KEY`) serves the
shop itself on http://localhost:3300. The numbers above come from
Flagsmith's own results for experiments #2 and #3; the simulator's
counts of what each shopper saw match the shoppers Flagsmith counted exactly.
