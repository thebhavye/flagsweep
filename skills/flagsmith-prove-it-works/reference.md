# Which reads record an experiment exposure

Flagsmith counts an identity in an experiment only once it has a
`$flag_exposure` event for the flag, and counts its conversions only after that
first exposure. Verified in each SDK's source and on a live instance.

| SDK | Records an exposure | Doesn't |
|---|---|---|
| Node (`@flagsmith/nodejs`) | `flagsmith.getExperimentFlag(flag, identifier)` | `getIdentityFlags(id).getFeatureValue/isFeatureEnabled/getFlag`, `getEnvironmentFlags()…` |
| Browser (`@flagsmith/flagsmith`) | `flagsmith.getExperimentFlag(flag)` | `getValue`, `hasFeature`, `getAllFlags` |
| React | `useExperiment(flag)` | `useFlags([flag])` |
| Python (`flagsmith`) | `flagsmith.get_experiment_flag(flag, identifier)` | `get_identity_flags(...).get_feature_value/is_feature_enabled` |
| Any SDK | `trackExposureEvent()` / `track_exposure_event()` called where the variant is shown | |
| OpenFeature, browser provider | any read, once `FlagsmithExposureHook` is added to the client | reads without the hook |
| OpenFeature, Python provider | reads evaluated with `FlagsmithExposureHook` (at the call or on the client) | reads without the hook |
| OpenFeature, Node provider | none: read the variant with the Flagsmith SDK's `getExperimentFlag()` | all `get*Value` |

A file that records the exposure once for the flag (for example with
`getExperimentFlag` at the top of a request) covers the other reads of that flag
in the same request.

## Other traps

- **A variant with no `key`** records no exposures. Check
  `flagsmith feature get <flag> --jq '[.variants[] | {key}]'`.
- **The code compares with a value no variant has** (`'StartFree'` vs
  `start_free`): those users get the control. Use the value the code checks.
- **Conversions sent before the exposure** don't count. Send the event where
  the conversion happens, after the page that showed the variant.
- **Only one open experiment per flag.** Complete the old one first.
