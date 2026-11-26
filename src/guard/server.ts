import { randomBytes } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { Environment, Feature, FeatureState, Tag } from '../flagsmith/types.js';
import { contractLines, mergeDescription } from '../analyze/contract.js';
import { formatCount, USAGE_PERIOD_DAYS } from '../analyze/usage.js';
import { groupByFlag, scanAll } from '../scan/index.js';
import type { ScanResult } from '../scan/types.js';
import { evaluateChange, explain, parseEvent, verifySignature, type FlagUpdatedEvent, type Verdict } from './evaluate.js';
import { GUARD_PAGE } from './page.js';

/** Shown on every flag whose code and Flagsmith disagree, kept in line by the guard. */
export const MISMATCH_TAG = {
  label: 'flagsweep: mismatch',
  color: '#D0021B',
  description: 'Flagsweep guard: the code reads this flag in a way its current value breaks. Run `flagsweep audit` for details.',
};

export interface GuardOptions {
  /** The repositories whose code is checked, scanned as one (a web app and its API, say). */
  roots: string[];
  exclude?: string[];
  client: FlagsmithClient;
  projectId: number;
  port: number;
  /** Address to listen on. Default 0.0.0.0, so a Flagsmith in Docker can reach it. */
  host?: string;
  /** Webhook secret. Requests without a valid signature are refused. */
  secret?: string;
  /** Register this URL as a webhook in every environment on start, and remove it on exit. */
  register?: string;
  /** Put an environment default back the moment a change breaks the code. */
  revert?: boolean;
  /** POST `{ "text": … }` here for each problem (Slack and most chat incoming webhooks accept it). */
  notify?: string;
  ignoreEnvironments?: string[];
  /** Keep each flag's Flagsweep notes in Flagsmith in line with the code: at start, and after every code change. */
  describe?: boolean;
  log?: (line: string) => void;
}

export interface GuardEvent {
  at: string;
  verdict?: Verdict;
  /** How much traffic the broken reads see: evaluations of the flag in that environment recently. */
  impact?: string;
  action: 'ignored' | 'ok' | 'flagged' | 'reverted' | 'fixed' | 'error';
  detail: string;
}

export interface RunningGuard {
  server: Server;
  url: string;
  events: GuardEvent[];
  /** Resolves when every queued webhook has been handled. For tests and the demo. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

export async function startGuard(options: GuardOptions): Promise<RunningGuard> {
  const log = options.log ?? ((line: string) => console.log(line));
  const { client, projectId } = options;
  const index = new CodeIndex(options.roots, options.exclude, log);
  const events: GuardEvent[] = [];
  const streams = new Set<ServerResponse>();
  const startedAt = new Date().toISOString();
  const record = (event: Omit<GuardEvent, 'at'>) => {
    const full = { at: new Date().toISOString(), ...event };
    events.unshift(full);
    events.length = Math.min(events.length, 100);
    for (const stream of streams) stream.write(`data: ${JSON.stringify(full)}\n\n`);
  };
  let secret = options.secret;
  if (options.register && !secret) secret = randomBytes(32).toString('hex'); // never printed

  // One webhook at a time, in order: a revert must see the state it reverts.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (event: FlagUpdatedEvent) => {
    queue = queue.then(() => handle(event)).catch((error: unknown) => {
      record({ action: 'error', detail: (error as Error).message });
      log(`guard: ${(error as Error).message}`);
    });
  };

  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') return reply(response, 200, { ok: true });
      if (request.method === 'GET') {
        // The page and its feed show code locations and flag values: this
        // machine only. Flagsmith's webhooks are POSTs and aren't affected.
        if (!isLocal(request)) return reply(response, 403, { error: 'the guard page is only served to this machine' });
        const route = (request.url ?? '/').split('?')[0];
        if (route === '/') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" });
          return response.end(GUARD_PAGE);
        }
        if (route === '/events') return reply(response, 200, events);
        if (route === '/status') {
          return reply(response, 200, {
            roots: options.roots,
            reads: index.count(),
            startedAt,
            verified: Boolean(secret),
            revert: Boolean(options.revert),
            describe: Boolean(options.describe),
            registered: Boolean(options.register),
          });
        }
        if (route === '/stream') {
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          response.write(': connected\n\n');
          streams.add(response);
          request.on('close', () => streams.delete(response));
          return;
        }
        return reply(response, 404, { error: 'not found' });
      }
      if (request.method !== 'POST') return reply(response, 405, { error: 'POST Flagsmith webhooks here' });
      const body = await readBody(request);
      if (secret && !verifySignature(body, header(request, 'x-flagsmith-signature'), secret)) {
        return reply(response, 401, { error: 'bad signature' });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        return reply(response, 400, { error: 'not JSON' });
      }
      const event = parseEvent(parsed);
      // Answer at once: Flagsmith waits at most 10 seconds and retries on failure.
      reply(response, 202, { accepted: event !== undefined });
      if (event) enqueue(event);
    } catch (error) {
      reply(response, 500, { error: (error as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port, options.host ?? '0.0.0.0', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  const url = `http://localhost:${port}`;

  const registered = options.register ? await register(options.register, secret!) : [];
  let describing: ReturnType<typeof setInterval> | undefined;
  if (options.describe) {
    await enqueueDescribe();
    // A code change marks the index dirty; within a couple of seconds the
    // notes follow, so the dashboard never describes code that's gone.
    describing = setInterval(() => {
      if (index.isDirty()) void enqueueDescribe();
    }, 2000);
    describing.unref();
  }
  log(`guard: watching ${index.count()} flag reads in ${options.roots.join(', ')}, listening on ${url}`);

  return {
    server,
    url,
    events,
    idle: () => queue,
    close: async () => {
      if (describing) clearInterval(describing);
      for (const stream of streams) stream.end();
      streams.clear();
      index.close();
      for (const hook of registered) {
        try {
          await client.deleteWebhook(hook.environmentKey, hook.id);
        } catch {
          // best effort: the environment may be gone
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  async function handle(event: FlagUpdatedEvent): Promise<void> {
    const name = event.data.new_state!.feature.name;
    const references = index.result().references.filter((r) => r.flag === name);
    const [project, environments, features] = await Promise.all([
      client.getProject(projectId),
      client.listEnvironments(projectId),
      client.listFeatures(projectId),
    ]);
    const feature = features.find((f) => f.name === name);
    if (!feature || (event.data.new_state!.feature.project?.id !== undefined && event.data.new_state!.feature.project.id !== projectId)) {
      record({ action: 'ignored', detail: `${name}: not in project ${projectId}` });
      return;
    }
    const ignored = new Set((options.ignoreEnvironments ?? []).map((n) => n.toLowerCase()));
    const checked = environments.filter((e) => !ignored.has(e.name.toLowerCase()));
    const states = new Map<number, FeatureState[]>();
    for (const environment of checked) {
      states.set(environment.id, (await client.listAllFeatureStates(environment.id)).filter((s) => s.feature === feature.id && !s.deleted_at));
    }

    const verdict = evaluateChange(event, references, feature, checked, states, { complete: !project.use_edge_identities });
    if (verdict.unread) {
      record({ verdict, action: 'ignored', detail: `${name}: not read in this repository` });
      return;
    }
    await syncTag(feature, verdict.current.length > 0);

    if (verdict.introduced.length === 0) {
      if (verdict.fixed.length > 0) {
        log(`\n✓ ${explain(verdict)}`);
        record({ verdict, action: 'fixed', detail: `${name}: fixed ${verdict.fixed.length} mismatch(es)` });
      } else {
        log(`guard: ${name} changed in ${verdict.environment}: the code reads it fine`);
        record({ verdict, action: 'ok', detail: `${name}: no new mismatches` });
      }
      return;
    }

    log(`\n✗ ${explain(verdict)}`);
    const impact = await impactOf(feature, event.data.new_state!.environment);
    if (impact) log(`  ${impact}`);
    let action: GuardEvent['action'] = 'flagged';
    let outcome = 'Tagged in Flagsmith.';
    if (options.revert) {
      const reverted = await revert(event, checked, feature, verdict);
      if (reverted === true) {
        action = 'reverted';
        outcome = `Reverted ${verdict.environment} to ${JSON.stringify(verdict.from?.value)} (${verdict.from?.enabled ? 'on' : 'off'}).`;
      } else {
        outcome = `Not reverted: ${reverted}`;
      }
    }
    log(`  → ${outcome}`);
    record({ verdict, action, detail: outcome, ...(impact ? { impact } : {}) });
    if (options.notify) await notify(`${explain(verdict)}${impact ? `\n${impact}` : ''}\n${outcome}`);
  }

  /** From Flagsmith's flag analytics: how often the flag was evaluated there recently. Best effort. */
  async function impactOf(feature: Feature, environment: { id: number; name: string }): Promise<string | undefined> {
    try {
      const days = await client.getEvaluationData(projectId, feature.id, environment.id, USAGE_PERIOD_DAYS);
      const total = days.reduce((sum, d) => sum + (d.count ?? 0), 0);
      if (total === 0) return undefined; // no analytics, or no traffic: nothing to claim
      return `${formatCount(total)} evaluations of ${feature.name} in ${environment.name} in the last ${USAGE_PERIOD_DAYS} days go through these reads.`;
    } catch {
      return undefined;
    }
  }

  function enqueueDescribe(): Promise<void> {
    queue = queue.then(syncDescriptions).catch((error: unknown) => log(`guard: updating flag notes failed: ${(error as Error).message}`));
    return queue;
  }

  async function syncDescriptions(): Promise<void> {
    const result = index.result();
    const byFlag = groupByFlag(result.references);
    const contract = { wrappers: result.wrappers, exposureHook: result.exposureHook ?? false };
    let updated = 0;
    for (const feature of await client.listFeatures(projectId)) {
      if (feature.is_archived) continue;
      const description = mergeDescription(feature.description, contractLines(byFlag.get(feature.name) ?? [], contract));
      if (description === (feature.description ?? '').replace(/\r\n/g, '\n').trim()) continue;
      await client.updateFeature(projectId, feature.id, { description });
      updated++;
    }
    if (updated > 0) {
      log(`guard: updated the Flagsweep notes on ${updated} flag(s) in Flagsmith`);
      record({ action: 'ok', detail: `notes updated on ${updated} flag(s)` });
    }
  }

  /** Put the environment default back as it was. Returns true, or why it didn't. */
  async function revert(event: FlagUpdatedEvent, environments: Environment[], feature: Feature, verdict: Verdict): Promise<true | string> {
    if (!verdict.revertible || !event.data.previous_state) return `only an environment default with a previous state can be reverted (this is a ${verdict.scope}).`;
    const environment = environments.find((e) => e.id === event.data.new_state!.environment.id);
    if (!environment) return 'environment not found.';
    if (environment.use_v2_feature_versioning) return 'the environment uses feature versioning; publish a new version instead.';
    const state = (await client.listAllFeatureStates(environment.id))
      .find((s) => s.feature === feature.id && s.identity === null && s.feature_segment === null && !s.deleted_at);
    if (!state) return 'feature state not found.';
    const previous = event.data.previous_state;
    await client.updateFeatureState(environment.api_key, state.id, { enabled: previous.enabled, feature_state_value: previous.feature_state_value });
    return true;
  }

  async function syncTag(feature: Feature, mismatched: boolean): Promise<void> {
    const tags = await client.listTags(projectId);
    let tag: Tag | undefined = tags.find((t) => t.label === MISMATCH_TAG.label);
    const has = tag !== undefined && feature.tags.includes(tag.id);
    if (mismatched === has) return;
    if (mismatched) {
      tag ??= await client.createTag(projectId, MISMATCH_TAG);
      await client.updateFeature(projectId, feature.id, { tags: [...feature.tags, tag.id] });
    } else {
      await client.updateFeature(projectId, feature.id, { tags: feature.tags.filter((t) => t !== tag!.id) });
    }
  }

  async function notify(text: string): Promise<void> {
    try {
      await fetch(options.notify!, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      log(`guard: notification failed: ${(error as Error).message}`);
    }
  }

  /** Point every environment's webhook at the guard, with a secret only this process knows. */
  async function register(target: string, webhookSecret: string): Promise<{ environmentKey: string; id: number }[]> {
    const created: { environmentKey: string; id: number }[] = [];
    for (const environment of await client.listEnvironments(projectId)) {
      const existing = (await client.listWebhooks(environment.api_key)).find((w) => w.url === target);
      const hook = { url: target, enabled: true, secret: webhookSecret };
      if (existing) {
        await client.updateWebhook(environment.api_key, existing.id, hook);
      } else {
        const made = await client.createWebhook(environment.api_key, hook);
        created.push({ environmentKey: environment.api_key, id: made.id });
      }
      log(`guard: webhook registered in ${environment.name}`);
    }
    return created;
  }
}

/** The scanned references, rescanned after files change. */
class CodeIndex {
  private current: ScanResult;
  private dirty = false;
  private readonly watchers: FSWatcher[] = [];

  constructor(private readonly roots: string[], private readonly exclude: string[] | undefined, log: (line: string) => void) {
    this.current = scanAll(roots, { exclude });
    for (const root of roots) {
      try {
        this.watchers.push(watch(root, { recursive: true }, (_event, file) => {
          if (file && !/(^|[\\/])(node_modules|\.git|dist|build)([\\/]|$)/.test(String(file))) this.dirty = true;
        }));
      } catch {
        log(`guard: file watching unavailable for ${root}; restart the guard after code changes there.`);
      }
    }
  }

  /** Whether the code changed since the last scan. */
  isDirty(): boolean {
    return this.dirty;
  }

  result(): ScanResult {
    if (this.dirty) {
      this.dirty = false;
      this.current = scanAll(this.roots, { exclude: this.exclude });
    }
    return this.current;
  }

  count(): number {
    return this.current.references.length;
  }

  close(): void {
    for (const watcher of this.watchers) watcher.close();
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function isLocal(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function reply(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}
