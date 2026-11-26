// End-to-end setup: a dedicated self-hosted Flagsmith in Docker (its own
// compose project and port, so the demo instance is never touched), an admin
// user, and the "Demo Shop" project seeded fresh for every run.
//
// Credentials are generated and kept in the system temp folder, never in the
// repository, and never printed.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';

export const E2E_PORT = process.env.FLAGSWEEP_E2E_PORT ?? '8020';
const COMPOSE_PROJECT = 'flagsweep-e2e';
const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const STATE = path.join(tmpdir(), 'flagsweep-e2e');
const HOST = `http://localhost:${E2E_PORT}`;
const API = `${HOST}/api/v1`;

declare module 'vitest' {
  export interface ProvidedContext {
    e2e: { apiUrl: string; apiKey: string; projectId: number; host: string };
  }
}

export default async function setup(project: TestProject): Promise<void> {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
  } catch {
    throw new Error('The end-to-end tests need Docker: start Docker Desktop (or the daemon) and run npm run test:e2e again.');
  }
  mkdirSync(STATE, { recursive: true });

  // The same compose file as the demo, as its own project on its own port.
  const up = spawnSync('docker', ['compose', '-f', 'infra/docker-compose.yml', '-p', COMPOSE_PROJECT, 'up', '-d'], {
    cwd: ROOT,
    env: { ...process.env, FLAGSMITH_PORT: E2E_PORT },
    encoding: 'utf8',
  });
  if (up.status !== 0) throw new Error(`docker compose up failed: ${up.stderr}`);
  await waitFor(`${HOST}/health/liveness/`, 10 * 60_000); // the first start runs migrations

  const token = await adminToken();
  const envFile = path.join(STATE, `demo.${E2E_PORT}.env`);
  const seed = spawnSync('node', ['infra/seed-demo.mjs'], {
    cwd: ROOT,
    env: { ...process.env, FLAGSMITH_TOKEN: token, FLAGSMITH_API_URL: API, FLAGSWEEP_DEMO_ENV: envFile },
    encoding: 'utf8',
  });
  if (seed.status !== 0) throw new Error(`Seeding failed: ${seed.stderr}`);
  const env = readEnv(envFile);
  project.provide('e2e', { apiUrl: API, apiKey: env.FLAGSMITH_API_KEY!, projectId: Number(env.FLAGSMITH_PROJECT_ID), host: HOST });
}

async function adminToken(): Promise<string> {
  const file = path.join(STATE, `admin.${E2E_PORT}.env`);
  if (existsSync(file)) {
    const { email, password } = readEnv(file);
    const login = await post('/auth/login/', { email, password });
    if (login.ok) return (login.body as { key: string }).key;
    throw new Error(`Could not log in to the e2e Flagsmith (${login.status}). Remove the volume with: docker compose -p ${COMPOSE_PROJECT} down -v`);
  }
  const email = 'e2e@flagsweep.test';
  const password = `Fs-${randomBytes(12).toString('base64url')}`;
  const signup = await post('/auth/users/', { email, password, re_password: password, first_name: 'E2E', last_name: 'Admin' });
  if (!signup.ok) throw new Error(`Could not create the e2e admin (${signup.status}). If an old volume exists: docker compose -p ${COMPOSE_PROJECT} down -v`);
  writeFileSync(file, `email=${email}\npassword=${password}\n`, { mode: 0o600 });
  return (signup.body as { key: string }).key;
}

async function post(route: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
  const response = await fetch(API + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : undefined };
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Flagsmith didn't come up at ${url}. Check: docker compose -p ${COMPOSE_PROJECT} logs flagsmith`);
}

function readEnv(file: string): Record<string, string> {
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
}
