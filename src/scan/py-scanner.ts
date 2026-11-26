import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PYTHON_METHODS, type SdkMethod } from './catalog.js';
import type { DynamicReference, FlagReference, Wrapper } from './types.js';

export interface PyScanOutput {
  references: FlagReference[];
  dynamic: DynamicReference[];
  wrappers: Wrapper[];
  errors: { file: string; message: string }[];
}

const SCRIPT = fileURLToPath(new URL('./py_scanner.py', import.meta.url));

/**
 * Scan Python files by running `py_scanner.py` with the local interpreter,
 * so Python is parsed by Python's own `ast` and not approximated.
 * Needs Python 3.9+ (for `ast.unparse`).
 */
export function scanPython(root: string, files: string[], methods: readonly SdkMethod[] = PYTHON_METHODS): PyScanOutput {
  if (files.length === 0) return { references: [], dynamic: [], wrappers: [], errors: [] };
  const python = findPython();
  if (!python) {
    return {
      references: [],
      dynamic: [],
      wrappers: [],
      errors: files.map((file) => ({ file, message: 'skipped: no Python 3.9+ found (set FLAGSWEEP_PYTHON)' })),
    };
  }
  // -I: isolated mode, so nothing from the scanned repo is importable by the scanner.
  const absoluteRoot = path.resolve(root);
  const result = spawnSync(python, ['-I', SCRIPT], {
    input: JSON.stringify({ root: absoluteRoot, files, methods }),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    cwd: absoluteRoot,
  });
  if (result.status !== 0) {
    throw new Error(`Python scanner failed (${python}): ${result.stderr || result.error?.message}`);
  }
  return JSON.parse(result.stdout) as PyScanOutput;
}

let cachedPython: string | null | undefined;

function findPython(): string | null {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = [process.env.FLAGSWEEP_PYTHON, 'python3', 'python', 'py'].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import sys; print(sys.version_info >= (3, 9))'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === 'True') return (cachedPython = candidate);
  }
  return (cachedPython = null);
}

export interface PyCleanOutput {
  changes: { file: string; before: string; after: string; removed: string[] }[];
  refusals: { file: string; line: number; reason: string; snippet: string }[];
  notes: { file: string; message: string }[];
}

const CODEMOD = fileURLToPath(new URL('./py_codemod.py', import.meta.url));

/**
 * Plan the removal of `flag` from Python files with `py_codemod.py`, parsed
 * and rewritten by Python's own `ast`. Nothing is written: the caller shows
 * the diff and applies it.
 */
export function cleanPython(
  root: string,
  files: string[],
  flag: string,
  state: { enabled: boolean; value: string | number | boolean | null },
  methods: readonly SdkMethod[] = PYTHON_METHODS,
): PyCleanOutput {
  if (files.length === 0) return { changes: [], refusals: [], notes: [] };
  const python = findPython();
  if (!python) throw new Error('Python 3.9+ is needed to rewrite Python files (set FLAGSWEEP_PYTHON).');
  const absoluteRoot = path.resolve(root);
  const result = spawnSync(python, ['-I', CODEMOD], {
    input: JSON.stringify({ root: absoluteRoot, files, methods, flag, state }),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    cwd: absoluteRoot,
  });
  if (result.status !== 0) throw new Error(`Python codemod failed (${python}): ${result.stderr || result.error?.message}`);
  return JSON.parse(result.stdout) as PyCleanOutput;
}
