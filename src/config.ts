import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FlagsmithAuth } from './flagsmith/client.js';

/** `flagsweep.config.json`. Secrets are never read from here. */
export interface FileConfig {
  apiUrl?: string;
  project?: number;
  /** Environments left out of the "same for every user" check. */
  ignoreEnvironments?: string[];
  /** Overrides the project's stale_flags_limit_days. */
  staleDays?: number;
  /** Chance to win needed to ship an experiment variant. */
  threshold?: number;
  /** Paths (relative to the repository root) not to scan. */
  exclude?: string[];
  /** Web URL of the repository, used for code-reference links in Flagsmith. */
  repositoryUrl?: string;
}

export interface ResolvedConfig extends FileConfig {
  /** The first repository: where flagsweep.config.json is read from, and what clean writes to. */
  root: string;
  /** Every repository scanned together, the first included. */
  roots: string[];
  apiUrl: string;
  project?: number;
  auth?: FlagsmithAuth;
  configFile?: string;
}

export const CONFIG_FILE = 'flagsweep.config.json';
const SECRET_KEYS = ['apiKey', 'api_key', 'token', 'key', 'masterApiKey'];

/**
 * Merge, highest priority first: command-line flags, environment variables,
 * `flagsweep.config.json` in the root, defaults.
 */
export function loadConfig(root: string, flags: Partial<FileConfig> = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const absoluteRoot = path.resolve(root);
  const configFile = path.join(absoluteRoot, CONFIG_FILE);
  let file: FileConfig = {};
  if (existsSync(configFile)) {
    const raw = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
    const leaked = SECRET_KEYS.filter((k) => k in raw);
    if (leaked.length > 0) {
      throw new Error(`${CONFIG_FILE} contains ${leaked.join(', ')}. Keep keys out of the repository: set FLAGSMITH_API_KEY instead.`);
    }
    file = raw as FileConfig;
  }

  const envProject = env.FLAGSMITH_PROJECT_ID ? Number(env.FLAGSMITH_PROJECT_ID) : undefined;
  const auth: FlagsmithAuth | undefined = env.FLAGSMITH_API_KEY
    ? { kind: 'api-key', key: env.FLAGSMITH_API_KEY }
    : env.FLAGSMITH_TOKEN
      ? { kind: 'token', token: env.FLAGSMITH_TOKEN }
      : undefined;

  return {
    ...file,
    ...stripUndefined(flags),
    root: absoluteRoot,
    roots: [absoluteRoot],
    apiUrl: flags.apiUrl ?? env.FLAGSMITH_API_URL ?? file.apiUrl ?? 'http://localhost:8000/api/v1',
    project: flags.project ?? envProject ?? file.project,
    auth,
    configFile: existsSync(configFile) ? configFile : undefined,
  };
}

/** Current commit, or "uncommitted" outside git. */
export function gitRevision(root: string): string {
  try {
    const rev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return rev || 'uncommitted';
  } catch {
    return 'uncommitted';
  }
}

/** Web URL of `origin`, normalised from SSH or HTTPS remotes. */
export function gitRepositoryUrl(root: string): string | undefined {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return remoteToWebUrl(remote);
  } catch {
    return undefined;
  }
}

export function remoteToWebUrl(remote: string): string | undefined {
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?\/?$/.exec(remote);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  try {
    const url = new URL(remote);
    url.username = '';
    url.password = '';
    url.pathname = url.pathname.replace(/\.git\/?$/, '');
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
