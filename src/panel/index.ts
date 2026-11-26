// `flagsweep panel`: a web page for flipping flags without code. Every flag
// across environments, with what the code makes of it; a toggle or a new
// value is checked against the code before it's saved, and saved only when
// the person confirms. Local only: it binds to 127.0.0.1 and every API call
// carries a per-session token, so another page in the browser can't drive it.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { classify } from '../analyze/classify.js';
import { fetchSnapshot } from '../analyze/snapshot.js';
import type { ResolvedConfig } from '../config.js';
import { checkChange, saveChange } from '../dash/index.js';
import { buildRows, type Change } from '../dash/model.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import { scanAll } from '../scan/index.js';
import { panelPage } from './page.js';

export interface PanelOptions {
  config: ResolvedConfig;
  client: FlagsmithClient;
  projectId: number;
  port: number;
}

export interface RunningPanel {
  server: Server;
  url: string;
  token: string;
  close(): Promise<void>;
}

/** What the page shows: flags, environments, code findings. */
export async function panelState(options: Pick<PanelOptions, 'config' | 'client' | 'projectId'>) {
  const { config, client, projectId } = options;
  const snapshot = await fetchSnapshot(client, projectId);
  const audit = classify(scanAll(config.roots, { exclude: config.exclude }), snapshot, { staleDays: config.staleDays, ignoreEnvironments: config.ignoreEnvironments, threshold: config.threshold });
  return {
    project: snapshot.project.name,
    environments: snapshot.environments.map((e) => ({ id: e.id, name: e.name, versioned: Boolean(e.use_v2_feature_versioning) })),
    rows: buildRows(audit, snapshot).map((row) => ({
      flag: row.flag,
      status: row.report.status,
      severity: row.report.severity,
      reasons: row.report.reasons,
      blockers: row.report.blockers,
      references: row.report.references.map((r) => ({ file: r.file, line: r.line, method: r.method })),
      mismatches: row.report.mismatches.map((m) => ({ file: m.file, line: m.line, message: m.message, hint: m.hint })),
      cells: Object.fromEntries([...row.cells].map(([id, cell]) => [id, cell])),
    })),
  };
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error('Request too large.');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export async function startPanel(options: PanelOptions): Promise<RunningPanel> {
  const token = randomBytes(18).toString('base64url');
  const environmentsById = async () => new Map((await options.client.listEnvironments(options.projectId)).map((e) => [e.id, e]));

  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://panel');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
          'Cache-Control': 'no-store',
        });
        return res.end(panelPage(token));
      }
      if (!url.pathname.startsWith('/api/')) return json(404, { error: 'Not found' });
      // The token is only in the page this server served: other origins can't read it.
      if (req.headers['x-flagsweep-token'] !== token) return json(403, { error: 'Missing or wrong token.' });

      if (req.method === 'GET' && url.pathname === '/api/state') return json(200, await panelState(options));
      if (req.method === 'POST' && url.pathname === '/api/check') {
        const input = (await body(req)) as { flag: string; environmentId: number; stateId: number; from: Change['from']; enabled?: boolean; typed?: string };
        const environment = (await environmentsById()).get(input.environmentId);
        if (!environment) return json(400, { error: 'Unknown environment.' });
        if (environment.use_v2_feature_versioning) return json(400, { error: `${environment.name} uses feature versioning; change it in the Flagsmith dashboard.` });
        const change: Change = {
          flag: input.flag, environment, stateId: input.stateId, from: input.from,
          to: { enabled: input.enabled ?? input.from.enabled, value: input.from.value },
          ...(input.typed !== undefined ? { typed: input.typed } : {}),
        };
        return json(200, await checkChange(change, options));
      }
      if (req.method === 'POST' && url.pathname === '/api/save') {
        const input = (await body(req)) as { change: Change };
        const environment = (await environmentsById()).get(input.change.environment.id);
        if (!environment) return json(400, { error: 'Unknown environment.' });
        const message = await saveChange({ ...input.change, environment }, options.client);
        return json(200, { message, saved: message.startsWith('Saved') });
      }
      return json(404, { error: 'Not found' });
    } catch (error) {
      return json(500, { error: (error as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    server,
    url: `http://127.0.0.1:${port}/`,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
