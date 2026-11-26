# Demo video script (about 3 minutes)

The judges score four things equally: use of Flagsmith, impact, creativity and
this video. The video has to show the problem, what we built, and how
Flagsmith fits in. Every shot below is a real command against self-hosted
Flagsmith; nothing is mocked.

**Before recording:**
- `npm run demo` on a fresh instance, then load `infra/demo.env`.
- `pip install openfeature-provider-flagsmith`, for the pricing service shot.
- Terminal at about 110 columns, with a large font.
- Flagsmith dashboard logged in (credentials in `infra/demo-admin.env`).
- A pull request with the report comment ready.

The experiment numbers differ per instance (one run gave 99.97% and +41%,
another 99.01% and +26.8%). Read out the ones on screen.

---

## 0:00 – 0:30 · The hook: one edit, every discount gone

**Screen:** a terminal running `python demo-workspace/pricing/run.py <Production key>`,
which prints `discount_percent -> 10` and a $100 cart at $90. Switch to the
Flagsmith dashboard and change `discount_percent` in Production from 10 to
12.5. Run it again:

```
discount_percent -> 0 (ERROR, TYPE_MISMATCH: Value for flag 'discount_percent' is not of type 'INTEGER')
quote(100.00) -> {'total': 100.0, 'discount': 0, ...}
```

> Someone bumped the discount from 10 to 12.5 percent. Every customer now
> gets zero. Flagsmith has no decimal type, so 12.5 was saved as text, and
> OpenFeature's get_integer_value quietly fell back to its default. Nothing
> crashed and nothing was logged. And on open-source Flagsmith there's no
> approval step: the edit went live the second it was saved.

Set it back to 10.

## 0:30 – 1:00 · The guard

**Screen:** a split screen. On the left,
`flagsweep guard demo-workspace --register http://host.docker.internal:8787/ --revert`.
On the right, the dashboard. Change `discount_percent` to 12.5 again.

> Flagsweep guard knows every place the code reads every flag. Flagsmith calls
> it on each change, with a signed webhook. Watch.

The terminal prints the ✗, the file and line, the reason, and "Reverted
Production to 10". Refresh the dashboard: the value is 10 again. Then the
"fixed" line arrives.

> Two problems from one edit. The payment service now charges full price,
> and the React banner still says 12.5% off: Flagsmith's own browser and
> Python SDKs read the same value differently. We measured all four official
> SDKs; Flagsweep models each one exactly. It found both, said why, and rolled
> the change back, seconds after it was saved. Without `--revert` it tags the flag in Flagsmith
> and posts to Slack instead.

## 1:00 – 1:30 · The audit: the same check, on code

**Screen:** `flagsweep audit demo-workspace --stale-days 0`

> The same check runs on every pull request. Flagsweep reads the code with
> the TypeScript compiler and Python's own parser, and checks what each read
> does with the value against everything Flagsmith can serve: every
> environment, segment and identity override, and experiment variant.

Point at, in order:
- **MISMATCH** `shipping_tier`: "the code checks for 'Express', but Flagsmith
  serves 'express', so express shipping can never show."
- **MISSING** `serch_v2`: "a typo; the SDK treats it as off. Did you mean
  search_v2?"
- **STALE** `new_checkout`: "same for every user, unchanged: ready to remove."
- **CONCLUDED + MISMATCH** `checkout_button`: "the experiment says Buy now
  wins. But the cart page shows the same button with getValue(), which never
  tells Flagsmith the shopper was in the experiment. Everyone who decides on
  the cart page is missing from that result. Flagsweep won't ship the winner
  until the experiment can see them."

## 1:30 – 1:55 · Cleaning flags in both languages

**Screen:** `flagsweep clean new_checkout demo-workspace --stale-days 0`, then
`flagsweep clean free_shipping demo-workspace --stale-days 0`.

> Removing a flag isn't find-and-replace. Flagsweep keeps what users get
> today and deletes the code that can never run again, including the imports
> and constants only it used. TypeScript, then Python with OpenFeature.

Type `y`. Then run `flagsweep scan --push` and switch to the Flagsmith
dashboard: each flag shows its code references, and the "flagsweep: remove"
tag.

## 1:55 – 2:20 · Shipping the experiment winner

**Screen:** complete the experiment in the Flagsmith dashboard. Back in the
terminal: `flagsweep clean checkout_button demo-workspace`.

> The experiment is complete. Flagsweep reads Flagsmith's own result and ships
> "Buy now": the flag and the losing branch are gone. `flagsweep archive` then
> closes the flag in Flagsmith.

## 2:20 – 2:45 · Proof on real code

**Screen:** the `docs/REAL-WORLD.md` table, then the `clean` diff on
Flagsmith's frontend and on its backend.

> We ran it on Flagsmith's own code. The frontend has 1,451 files: Flagsweep
> found the team's wrapper functions on its own and 114 flag reads in seven
> seconds. The backend reads its flags through OpenFeature: 13 reads, found
> and removed the same way.

## 2:45 – 3:00 · Close

**Screen:** the pull request comment from the GitHub Action.

> In CI it fails the pull request when code breaks a flag. In production the
> guard catches the dashboard edit that breaks code. Flagsweep keeps your code
> and your flags telling the same story.

---

### Shots to capture as stills for the submission

1. `run.py` before and after the edit: 10% → 0%, with TYPE_MISMATCH.
2. The guard terminal: ✗, the reason, "Reverted Production to 10".
3. The Flagsmith dashboard with the "flagsweep: mismatch" tag (run the guard without `--revert`).
4. The terminal audit with the mismatch and the other statuses.
5. The `clean` diffs: TypeScript `new_checkout` and Python `free_shipping`.
6. The Flagsmith dashboard: code references on a flag, and the tag.
7. The pull request comment with the "code and Flagsmith disagree" table.
8. The diff on Flagsmith's own frontend.
