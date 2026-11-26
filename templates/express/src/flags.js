// Every flag read in this app goes through these three helpers, so each one
// is used the way Flagsmith needs it:
//
//   isOn(flag, user)     on or off for this user: rollouts and kill switches
//   variant(flag, user)  which version this user is in: experiments. Uses
//                        getExperimentFlag(), which records the exposure;
//                        without it, users who see a variant are left out of
//                        the experiment's results
//   track(event, user)   a conversion, counted by the experiment's metrics
//
// Flagsweep finds reads through these helpers on its own.
import { Flagsmith } from '@flagsmith/nodejs';

const environmentKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
if (!environmentKey) throw new Error('Set FLAGSMITH_ENVIRONMENT_KEY (see .env.example).');
const host = (process.env.FLAGSMITH_HOST ?? 'https://edge.api.flagsmith.com').replace(/\/+$/, '');

const flagsmith = new Flagsmith({
  environmentKey,
  apiUrl: `${host}/api/v1/`,
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: `${host}/api/` },
  // If Flagsmith can't be reached, every flag is off: the app keeps working.
  defaultFlagHandler: () => ({ enabled: false, value: null, isDefault: true }),
});

export async function isOn(flag, user) {
  const flags = await flagsmith.getIdentityFlags(user);
  return flags.isFeatureEnabled(flag);
}

export async function variant(flag, user) {
  const result = await flagsmith.getExperimentFlag(flag, user);
  return result.value;
}

export function track(event, user) {
  flagsmith.trackEvent(event, { identifier: user });
}

export async function close() {
  await flagsmith.close();
}
