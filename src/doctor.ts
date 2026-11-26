// `flagsweep doctor`: is everything set up for Flagsweep to work, and if not,
// exactly what to change. Each check is independent, so one failure doesn't
// hide the rest.

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { runtimeOf } from './analyze/mismatch.js';
import { FlagsmithApiError, type FlagsmithClient } from './flagsmith/client.js';
import type { Environment, Feature, Project } from './flagsmith/types.js';
import { verifySignature } from './guard/evaluate.js';
import type { ScanResult } from './scan/types.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to change, when something is wrong. */
  fix?: string;
}

export interface DoctorInput {
  client: FlagsmithClient;
  apiUrl: string;
  projectId: number | undefined;
  hasAuth: boolean;
  scan: ScanResult;
  /** Check that Flagsmith can deliver webhooks to this URL (where `guard` would listen). */
  webhookUrl?: string;
  /** Local port to listen on for the webhook test; defaults to the URL's port. */
  webhookPort?: number;
}

export async function runDoctor(input: DoctorInput): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (check: Check) => checks.push(check);
  const { client, scan } = input;

  // ---- connection ----------------------------------------------------------
  if (!input.hasAuth) {
    add({ name: 'Credentials', status: 'fail', detail: 'No FLAGSMITH_API_KEY or FLAGSMITH_TOKEN is set.', fix: 'Create an organisation master API key in Flagsmith (Organisation settings → API keys) and set FLAGSMITH_API_KEY.' });
  }
  if (input.projectId === undefined) {
    add({ name: 'Project', status: 'fail', detail: 'No project id.', fix: 'Set FLAGSMITH_PROJECT_ID, pass --project, or add "project" to flagsweep.config.json.' });
  }
  let project: Project | undefined;
  let environments: Environment[] = [];
  let features: Feature[] = [];
  if (input.hasAuth && input.projectId !== undefined) {
    try {
      project = await client.getProject(input.projectId);
      [environments, features] = await Promise.all([client.listEnvironments(input.projectId), client.listFeatures(input.projectId)]);
      add({ name: 'Flagsmith', status: 'ok', detail: `Connected to ${input.apiUrl}: project "${project.name}", ${environments.length} environment(s), ${features.filter((f) => !f.is_archived).length} flag(s).` });
    } catch (error) {
      add(connectionFailure(error, input.apiUrl, input.projectId));
    }
  }
  if (project?.use_edge_identities) {
    add({ name: 'Edge identities', status: 'warn', detail: 'This project stores identity overrides outside the core API, so Flagsweep cannot check them.' });
  }

  // ---- code ------------------------------------------------------------------
  const flags = new Set(scan.references.map((r) => r.flag));
  const skippedPython = scan.errors.filter((e) => e.message.startsWith('skipped: no Python'));
  const otherErrors = scan.errors.filter((e) => !skippedPython.includes(e));
  add({
    name: 'Code',
    status: scan.references.length > 0 ? 'ok' : 'warn',
    detail: `${scan.files} file(s) scanned: ${scan.references.length} flag read(s) of ${flags.size} flag(s)`
      + ((scan.wrappers ?? []).length > 0 ? `, ${scan.wrappers.length} wrapper function(s) found` : '')
      + (scan.dynamic.length > 0 ? `, ${scan.dynamic.length} read(s) with a runtime name` : '') + '.',
    fix: scan.references.length === 0 ? 'Point Flagsweep at the folder that holds the code (several folders work: flagsweep doctor ./web ./api).' : undefined,
  });
  if (skippedPython.length > 0) {
    add({ name: 'Python', status: 'fail', detail: `${skippedPython.length} Python file(s) skipped: no Python 3.9+ found.`, fix: 'Install Python 3.9 or later, or set FLAGSWEEP_PYTHON to its path.' });
  }
  if (otherErrors.length > 0) {
    add({ name: 'Parse errors', status: 'warn', detail: `${otherErrors.length} file(s) couldn't be read fully, e.g. ${otherErrors[0]!.file}: ${otherErrors[0]!.message}` });
  }
  if (features.length > 0) {
    const known = new Set(features.map((f) => f.name));
    const missing = [...flags].filter((f) => !known.has(f));
    if (missing.length > 0) {
      add({ name: 'Flags in code', status: 'warn', detail: `${missing.length} flag(s) read in code don't exist in this project: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}.`, fix: 'Check the project id, or run flagsweep audit for typo suggestions.' });
    }
  }

  // ---- OpenFeature -----------------------------------------------------------
  const openFeature = scan.references.filter((r) => r.runtime);
  if (openFeature.length > 0) {
    const counts = new Map<string, number>();
    for (const r of openFeature) counts.set(runtimeOf(r), (counts.get(runtimeOf(r)) ?? 0) + 1);
    const unknown = counts.get('js') ?? 0;
    add({
      name: 'OpenFeature',
      status: unknown > 0 ? 'warn' : 'ok',
      detail: `${openFeature.length} OpenFeature read(s): ${[...counts].map(([runtime, n]) => `${n} ${runtime === 'js' ? 'JS with an unknown provider' : `on the ${runtime} provider`}`).join(', ')}.`,
      fix: unknown > 0 ? 'The Node and web providers convert values differently. Import @openfeature/server-sdk or @openfeature/web-sdk in those files, or depend on exactly one Flagsmith provider in package.json, so Flagsweep knows which applies.' : undefined,
    });
  }

  // ---- experimentation and analytics ----------------------------------------
  if (environments.length > 0) {
    try {
      await client.listExperiments(environments[0]!.api_key);
      add({ name: 'Experiments', status: 'ok', detail: 'Experimentation is enabled: experiment results and exposure are checked.' });
    } catch (error) {
      if (error instanceof FlagsmithApiError && (error.status === 404 || error.status === 403)) {
        add({ name: 'Experiments', status: 'info', detail: 'Experimentation is not enabled on this instance; experiment checks are skipped.' });
      }
    }
    // Flags read in the most places first: the likeliest to be evaluated.
    const readCounts = new Map<string, number>();
    for (const r of scan.references) readCounts.set(r.flag, (readCounts.get(r.flag) ?? 0) + 1);
    add(await analyticsCheck(client, input.projectId!, environments, features, readCounts));
  }

  // ---- webhooks for the guard ------------------------------------------------
  if (input.webhookUrl && environments.length > 0) {
    add(await webhookCheck(client, environments[0]!, input.webhookUrl, input.webhookPort));
  } else if (!input.webhookUrl) {
    add({ name: 'Guard webhooks', status: 'info', detail: 'Not checked. Pass --webhook-url <url> (where flagsweep guard will listen) to have Flagsmith send it a real test webhook.' });
  }
  return checks;
}

function connectionFailure(error: unknown, apiUrl: string, projectId: number): Check {
  if (error instanceof FlagsmithApiError) {
    if (error.status === 401 || error.status === 403) {
      return { name: 'Flagsmith', status: 'fail', detail: `Flagsmith refused the key (${error.status}).`, fix: 'Use an organisation master API key (or a user token) with access to this project.' };
    }
    if (error.status === 404) {
      return { name: 'Flagsmith', status: 'fail', detail: `No project ${projectId} for this key.`, fix: 'Check FLAGSMITH_PROJECT_ID: the id is in the project URL in the dashboard.' };
    }
    return { name: 'Flagsmith', status: 'fail', detail: `Flagsmith answered ${error.status}.` };
  }
  return { name: 'Flagsmith', status: 'fail', detail: `Can't reach ${apiUrl}: ${(error as Error).message}`, fix: 'Check FLAGSMITH_API_URL: it ends in /api/v1, e.g. http://localhost:8000/api/v1.' };
}

/** A few flags the code reads, in the production-like environment: did anything report evaluations? */
async function analyticsCheck(client: FlagsmithClient, projectId: number, environments: Environment[], features: Feature[], readCounts: Map<string, number>): Promise<Check> {
  const production = environments.find((e) => /^prod(uction)?$/i.test(e.name)) ?? environments.find((e) => /prod/i.test(e.name)) ?? environments[environments.length - 1]!;
  // Flagsmith allows 5 requests a minute on this endpoint: up to 4 flags,
  // the most-read first, stopping at the first one with evaluations.
  const sample = features
    .filter((f) => !f.is_archived && readCounts.has(f.name))
    .sort((a, b) => (readCounts.get(b.name) ?? 0) - (readCounts.get(a.name) ?? 0) || a.name.localeCompare(b.name))
    .slice(0, 4);
  if (sample.length === 0) return { name: 'Flag analytics', status: 'info', detail: 'No flags read in code exist in this project yet, so analytics were not sampled.' };
  try {
    const tried: string[] = [];
    for (const feature of sample) {
      tried.push(feature.name);
      const count = (await client.getEvaluationData(projectId, feature.id, production.id, 30)).reduce((sum, d) => sum + (d.count ?? 0), 0);
      if (count > 0) {
        return { name: 'Flag analytics', status: 'ok', detail: `SDKs report evaluations in ${production.name} (${feature.name}: ${count.toLocaleString('en-US')} in 30 days): audit --usage, archive and the guard can use them.` };
      }
    }
    return { name: 'Flag analytics', status: 'warn', detail: `No evaluations recorded in ${production.name} in 30 days for ${tried.join(', ')}.`, fix: 'Turn on analytics in your SDKs (e.g. enableAnalytics: true) for runtime evidence. Flagsmith rolls up counts hourly, so new traffic shows within the hour. If these flags are simply never evaluated, audit --usage will say so.' };
  } catch (error) {
    return { name: 'Flag analytics', status: 'warn', detail: `Couldn't read flag analytics: ${(error as Error).message}` };
  }
}

/**
 * Ask Flagsmith to send a real test webhook to the URL, with a temporary
 * listener on the local port, and check it arrived with a valid signature.
 */
async function webhookCheck(client: FlagsmithClient, environment: Environment, url: string, port?: number): Promise<Check> {
  const listenPort = port ?? Number(new URL(url).port || 80);
  const secret = randomBytes(16).toString('hex');
  let received: { signed: boolean } | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (c: Buffer) => chunks.push(c));
    request.on('end', () => {
      received = { signed: verifySignature(Buffer.concat(chunks), request.headers['x-flagsmith-signature'] as string | undefined, secret) };
      response.writeHead(200).end('ok');
    });
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(listenPort, '0.0.0.0', resolve));
  } catch (error) {
    return { name: 'Guard webhooks', status: 'fail', detail: `Couldn't listen on port ${listenPort}: ${(error as Error).message}`, fix: 'Stop whatever uses that port (a running guard?), or pass --webhook-port.' };
  }
  try {
    await client.request('POST', '/webhooks/test/', { webhook_url: url, secret, scope: { type: 'environment', id: environment.api_key } });
    if (!received) return { name: 'Guard webhooks', status: 'fail', detail: `Flagsmith reported success, but nothing arrived on port ${listenPort}.`, fix: 'The URL reaches something else: check it points at this machine and port.' };
    if (!received.signed) return { name: 'Guard webhooks', status: 'fail', detail: 'A webhook arrived, but its signature did not verify.', fix: 'Something between Flagsmith and this machine changes the request body.' };
    return { name: 'Guard webhooks', status: 'ok', detail: `Flagsmith delivered a signed test webhook to ${url}: flagsweep guard --register ${url} will work.` };
  } catch (error) {
    const body = error instanceof FlagsmithApiError ? error.body : (error as Error).message;
    const host = new URL(url).hostname;
    if (/internal or private network/i.test(body)) {
      return {
        name: 'Guard webhooks',
        status: 'fail',
        detail: `Flagsmith refuses ${host}: it blocks webhooks to private addresses (SSRF protection).`,
        fix: `On the Flagsmith server and task processor, set SSRF_ALLOWED_HOSTS=${host}. For Flagsmith in Docker on this machine, use http://host.docker.internal:${listenPort}/ with SSRF_ALLOWED_HOSTS=host.docker.internal (as infra/docker-compose.yml does).`,
      };
    }
    if (/could not connect/i.test(body)) {
      return {
        name: 'Guard webhooks',
        status: 'fail',
        detail: `Flagsmith can't connect to ${url}.`,
        fix: host === 'localhost' || host === '127.0.0.1'
          ? `From inside Docker, localhost is the container itself: use http://host.docker.internal:${listenPort}/.`
          : 'Check the address is reachable from the Flagsmith server (firewall, DNS, the port).',
      };
    }
    return { name: 'Guard webhooks', status: 'fail', detail: `The test webhook failed: ${body.slice(0, 200)}` };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
