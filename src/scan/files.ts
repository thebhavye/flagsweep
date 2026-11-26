import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

/** Read by the TypeScript scanner. Vue and Svelte components' <script> blocks are included (see sfc.ts). */
export const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'];
export const PY_EXTENSIONS = ['.py'];

const ALWAYS_SKIPPED = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  '.turbo', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', 'site-packages',
]);

export interface ListOptions {
  /** Glob-free path prefixes, relative to root, to leave out. */
  exclude?: string[];
}

/**
 * Source files under `root`, relative and with forward slashes.
 *
 * Inside a git work tree this asks git, so `.gitignore` is respected and
 * generated files stay out. Elsewhere it walks the tree, skipping
 * dependency and build folders.
 */
export function listSourceFiles(root: string, options: ListOptions = {}): string[] {
  const wanted = new Set([...JS_EXTENSIONS, ...PY_EXTENSIONS]);
  const exclude = (options.exclude ?? []).map((p) => toPosix(p).replace(/^\.\//, '').replace(/\/$/, ''));
  const files = (gitFiles(root) ?? walk(root))
    .filter((f) => wanted.has(path.extname(f)))
    .filter((f) => !f.endsWith('.d.ts'))
    .filter((f) => !f.split('/').some((segment) => ALWAYS_SKIPPED.has(segment)))
    .filter((f) => !exclude.some((e) => f === e || f.startsWith(`${e}/`)));
  return [...new Set(files)].sort();
}

function gitFiles(root: string): string[] | undefined {
  try {
    // A folder the enclosing repository ignores (a scratch copy, a build
    // output someone points us at) would list nothing: walk it instead.
    execFileSync('git', ['check-ignore', '-q', '.'], { cwd: root, stdio: 'ignore' });
    return undefined; // exit 0: the folder is ignored
  } catch {
    // Exit 1: not ignored (or not a repository); carry on with git below.
  }
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 },
    );
    return out.split('\0').filter(Boolean).map(toPosix);
  } catch {
    return undefined;
  }
}

function walk(root: string, dir = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (ALWAYS_SKIPPED.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}
