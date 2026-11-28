import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setupFindings } from '../analyze/setup.js';
import { JS_METHODS, PYTHON_METHODS, type SdkMethod } from './catalog.js';
import { JS_EXTENSIONS, PY_EXTENSIONS, listSourceFiles } from './files.js';
import { scanJavaScript } from './js-scanner.js';
import { scanPython } from './py-scanner.js';
import type { FlagReference, ScanResult } from './types.js';

export interface ScanOptions {
  exclude?: string[];
  /** Extra SDK wrappers to treat as flag reads, for example your own `isOn(flag)`. */
  extraJsMethods?: SdkMethod[];
  extraPythonMethods?: SdkMethod[];
}

export function scan(root: string, options: ScanOptions = {}): ScanResult {
  const absoluteRoot = path.resolve(root);
  const files = listSourceFiles(absoluteRoot, { exclude: options.exclude });
  const jsFiles = files.filter((f) => JS_EXTENSIONS.includes(path.extname(f)));
  const pyFiles = files.filter((f) => PY_EXTENSIONS.includes(path.extname(f)));

  const js = scanJavaScript(absoluteRoot, jsFiles, [...JS_METHODS, ...(options.extraJsMethods ?? [])]);
  const py = scanPython(absoluteRoot, pyFiles, [...PYTHON_METHODS, ...(options.extraPythonMethods ?? [])]);

  const byPosition = (a: { file: string; line: number; column: number }, b: typeof a) =>
    a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;

  return {
    root: absoluteRoot,
    files: files.length,
    references: [...js.references, ...py.references].sort((a, b) => byPosition(a, b) || a.flag.localeCompare(b.flag)),
    dynamic: [...js.dynamic, ...py.dynamic].sort(byPosition),
    wrappers: [...js.wrappers, ...py.wrappers],
    exposureHook: js.exposureHook ?? false,
    setup: setupFindings(files.flatMap((f) => {
      try {
        const text = readFileSync(path.join(absoluteRoot, f), 'utf8');
        return /flagsmith|getExperimentFlag|get_experiment_flag/i.test(text) ? [{ file: f, text }] : [];
      } catch { return []; }
    })),
    errors: [...js.errors, ...py.errors].sort((a, b) => a.file.localeCompare(b.file)),
  };
}

/**
 * Scan several repositories as one code base, for flags read by more than one
 * service: a React app in one repository and the Python service in another.
 * Each repository's paths are prefixed with its folder name (`web/src/…`,
 * `api/pricing.py`), so reads stay distinct and reports say where each is.
 * One root behaves exactly like `scan`.
 */
export function scanAll(roots: string[], options: ScanOptions = {}): ScanResult {
  if (roots.length <= 1) return scan(roots[0] ?? '.', options);
  const labels = uniqueLabels(roots);
  const merged: ScanResult = { root: path.resolve(roots[0]!), files: 0, references: [], dynamic: [], wrappers: [], errors: [], exposureHook: false, setup: [] };
  roots.forEach((root, i) => {
    const label = labels[i]!;
    const prefix = (file: string) => `${label}/${file}`;
    const result = scan(root, options);
    merged.files += result.files;
    merged.references.push(...result.references.map((r) => ({ ...r, file: prefix(r.file) })));
    merged.dynamic.push(...result.dynamic.map((d) => ({ ...d, file: prefix(d.file) })));
    merged.wrappers.push(...result.wrappers.map((w) => ({ ...w, file: prefix(w.file) })));
    merged.errors.push(...result.errors.map((e) => ({ ...e, file: prefix(e.file) })));
    merged.exposureHook ||= result.exposureHook ?? false;
    merged.setup!.push(...(result.setup ?? []).map((x) => ({ ...x, file: prefix(x.file) })));
  });
  return merged;
}

/** A short, distinct name per root: its folder name, with parent folders added where two collide. */
export function uniqueLabels(roots: string[]): string[] {
  const parts = roots.map((r) => path.resolve(r).split(/[\\/]+/).filter(Boolean));
  const depth = parts.map(() => 1);
  for (let round = 0; round < 10; round++) {
    const labels = parts.map((p, i) => p.slice(-depth[i]!).join('/'));
    const clashes = labels.map((l) => labels.filter((x) => x === l).length > 1);
    if (!clashes.some(Boolean)) return labels;
    clashes.forEach((c, i) => { if (c && depth[i]! < parts[i]!.length) depth[i]!++; });
  }
  return parts.map((p) => p.join('/'));
}

/** References grouped by flag name. */
export function groupByFlag(references: FlagReference[]): Map<string, FlagReference[]> {
  const groups = new Map<string, FlagReference[]>();
  for (const ref of references) {
    const list = groups.get(ref.flag) ?? [];
    list.push(ref);
    groups.set(ref.flag, list);
  }
  return groups;
}
