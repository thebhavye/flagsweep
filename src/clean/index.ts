import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import ts from 'typescript';
import type { ResolvedState } from '../analyze/classify.js';
import { JS_EXTENSIONS, listSourceFiles, PY_EXTENSIONS } from '../scan/files.js';
import { createScanProgram, detectWrappers, findReadSites, programName } from '../scan/js-scanner.js';
import { isSfc, restoreScripts, virtualText } from '../scan/sfc.js';
import { JS_METHODS, type SdkMethod } from '../scan/catalog.js';
import { cleanPython } from '../scan/py-scanner.js';
import { Constants } from './constants.js';
import { applyEdits, outermost, preferredQuote } from './edits.js';
import { replaceReads, type Refusal } from './replace.js';
import { parse, simplify } from './simplify.js';
import { removeNewlyUnused } from './unused.js';

export interface FileChange {
  /** Relative to the root, forward slashes. */
  file: string;
  before: string;
  after: string;
  /** Imports and constants removed because nothing uses them any more. */
  removed: string[];
}

export interface CleanResult {
  flag: string;
  state: ResolvedState;
  changes: FileChange[];
  /** Reads left in place, per file. The flag can't be archived until these are handled. */
  refusals: (Refusal & { file: string })[];
  notes: string[];
}

export interface CleanOptions {
  exclude?: string[];
}

/**
 * Work out the rewrite that removes `flag` from the code, serving `state` to
 * everyone. Nothing is written: the caller shows the diff and applies it.
 */
export function planClean(root: string, flag: string, state: ResolvedState, options: CleanOptions = {}): CleanResult {
  const absoluteRoot = path.resolve(root);
  const files = listSourceFiles(absoluteRoot, { exclude: options.exclude });
  const jsFiles = files.filter((f) => JS_EXTENSIONS.includes(path.extname(f)));
  const result: CleanResult = { flag, state, changes: [], refusals: [], notes: [] };

  const program = createScanProgram(absoluteRoot, jsFiles);
  const checker = program.getTypeChecker();
  const sourceFiles = jsFiles.flatMap((f) => program.getSourceFile(programName(path.resolve(absoluteRoot, f))) ?? []);
  const methods: SdkMethod[] = [...JS_METHODS, ...detectWrappers(sourceFiles, checker)];

  for (const file of jsFiles) {
    const sourceFile = program.getSourceFile(programName(path.resolve(absoluteRoot, file)));
    if (!sourceFile) continue;
    const sites = findReadSites(sourceFile, checker, methods).filter((s) => s.names?.includes(flag));
    if (sites.length === 0) continue;

    const constants = new Constants(preferredQuote(sourceFile));
    const replaced = replaceReads(sourceFile, checker, sites, flag, state, constants);
    result.refusals.push(...replaced.refusals.map((r) => ({ ...r, file })));
    result.notes.push(...replaced.notes.map((n) => `${file} ${n}`));
    if (replaced.edits.length === 0) continue;

    const original = readFileSync(path.resolve(absoluteRoot, file), 'utf8');
    // A component is rewritten through its virtual file (scripts only, same
    // positions), then its script blocks are put back into the real file.
    const component = isSfc(file);
    const code = component ? virtualText(original) : original;
    if (code !== sourceFile.text) throw new Error(`${file} changed while it was being read`);
    const codeName = component ? sourceFile.fileName : file;
    const rewritten = applyEdits(code, outermost(replaced.edits));
    const simplified = constants.finalise(simplify(rewritten, codeName, constants));
    const { text: newCode, removed } = removeNewlyUnused(code, simplified, codeName);

    let text = newCode;
    if (component) {
      const restored = restoreScripts(original, newCode);
      // The round trip must be exact: the restored component, blanked again, is the rewritten code.
      if (restored === undefined || virtualText(restored) !== newCode) {
        result.refusals.push({ file, line: 1, reason: "couldn't put the rewritten <script> back into the component safely; rewrite it by hand", snippet: '' });
        continue;
      }
      text = restored;
    }

    verify({ root: absoluteRoot, files: jsFiles, program, methods }, file, code, newCode, text, flag, replaced.refusals.length, codeName);
    if (text !== original) result.changes.push({ file, before: original, after: text, removed });
  }

  // Python is rewritten by Python's own ast (py_codemod.py), with the same
  // phases and the same rules: verify, or change nothing.
  const pyFiles = files.filter((f) => PY_EXTENSIONS.includes(path.extname(f)));
  if (pyFiles.length > 0) {
    const py = cleanPython(absoluteRoot, pyFiles, flag, { enabled: state.enabled, value: state.value });
    result.changes.push(...py.changes);
    result.refusals.push(...py.refusals);
    result.notes.push(...py.notes.map((n) => `${n.file} ${n.message}`));
  }
  return result;
}

/**
 * Last line of defence before anything is shown or written: the new text
 * must parse as cleanly as the old one, contain no leftover markers, and no
 * longer read the flag except where a read was refused.
 */
function verify(
  context: { root: string; files: string[]; program: ts.Program; methods: SdkMethod[] },
  file: string,
  before: string,
  after: string,
  /** The whole new file: for a component, `after` is only its scripts. */
  fullAfter: string,
  flag: string,
  refused: number,
  codeName: string = file,
): void {
  if (after.includes('__flagsweep_')) throw new Error(`internal error: ${file} still contains a codemod marker`);
  const errorsBefore = syntaxErrors(parse(before, codeName)).length;
  const errorsAfter = syntaxErrors(parse(after, codeName));
  if (errorsAfter.length > errorsBefore) {
    throw new Error(`internal error: rewriting ${file} produced invalid syntax (${errorsAfter[0]}). Nothing was changed.`);
  }

  // Re-scan the rewritten text inside the whole program, so flag names
  // imported from other files still resolve: reads of the flag should be gone.
  // Every other file is reused from the original program, so this is cheap.
  const fileName = path.resolve(context.root, file);
  const program = createScanProgram(context.root, context.files, { replace: { fileName, text: fullAfter }, oldProgram: context.program });
  const sourceFile = program.getSourceFile(programName(fileName));
  if (!sourceFile) throw new Error(`internal error: could not re-read ${file} for verification`);
  // Wrappers are matched by name here, not declaration: looser, so a leftover
  // read is more likely to be caught, never less.
  const methods = context.methods.map((m) => (m.declaration ? { ...m, declaration: undefined } : m));
  const remaining = findReadSites(sourceFile, program.getTypeChecker(), methods).filter((s) => s.names?.includes(flag) && s.names.length === 1).length;
  if (remaining > refused) {
    throw new Error(`internal error: ${file} still reads "${flag}" in ${remaining - refused} place(s) after rewriting. Nothing was changed.`);
  }
}

function syntaxErrors(sourceFile: ts.SourceFile): string[] {
  const diagnostics = (sourceFile as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
  return diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

export function renderDiff(change: FileChange): string {
  return createTwoFilesPatch(`a/${change.file}`, `b/${change.file}`, change.before, change.after, '', '', { context: 3 });
}
