import path from 'node:path';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { FLAG_RECEIVER, JS_FLAGSMITH_MODULE, JS_METHODS, JS_OPENFEATURE_MODULES, OPENFEATURE_RECEIVER, type OpenFeatureRuntime, type ReadKind, type SdkMethod } from './catalog.js';
import type { DynamicReference, FlagReference, Language, Resolution, Wrapper } from './types.js';
import { toPosix } from './files.js';
import { comparisonsFor, literalOf } from './js-usage.js';
import { isSfc, realName, sfcIsTypeScript, sfcScriptKind, virtualName, virtualText } from './sfc.js';

export interface JsScanOutput {
  references: FlagReference[];
  dynamic: DynamicReference[];
  wrappers: Wrapper[];
  errors: { file: string; message: string }[];
  /** The browser OpenFeature provider's FlagsmithExposureHook appears in the code. */
  exposureHook?: boolean;
}

/**
 * One place in a file where the SDK reads a flag. Shared by the scanner,
 * which reports it, and the codemod, which rewrites it, so both agree on
 * exactly what counts as a flag read.
 */
export interface ReadSite {
  /** The call, or for `getAllFlags().x` the property access. */
  node: ts.Expression;
  method: string;
  read: ReadKind;
  /** The expression naming the flag. For `useFlags([...])`, the list element. */
  arg: ts.Expression | undefined;
  /** Undefined when the name is only known at runtime. */
  names?: string[];
  resolution?: Resolution;
  /** The catalog entry or wrapper the call matched. */
  sdk?: SdkMethod;
}

const RESOLVE_EXTENSIONS: [string, ts.Extension][] = [
  ['.ts', ts.Extension.Ts], ['.tsx', ts.Extension.Tsx], ['.mts', ts.Extension.Mts], ['.cts', ts.Extension.Cts],
  ['.js', ts.Extension.Js], ['.jsx', ts.Extension.Jsx], ['.mjs', ts.Extension.Mjs], ['.cjs', ts.Extension.Cjs],
];

/**
 * Resolve imports only against the files being scanned, in memory.
 *
 * TypeScript's own resolver probes the disk for every candidate path of
 * every import, including walking up for node_modules. On a 1,500-file
 * frontend that was 18 of the 23 seconds a scan took. Only imports between
 * scanned files matter here (that's where flag-name constants come from), so
 * nothing outside the set is looked for. The project's tsconfig `baseUrl` and
 * `paths` aliases are honoured, since many apps import through them.
 */
function inMemoryResolver(root: string, files: string[]) {
  const known = new Map<string, string>();
  for (const file of files) {
    const absolute = path.resolve(root, file);
    known.set(absolute.toLowerCase(), programName(absolute));
  }
  const rootAliases = readPathAliases(root) ?? NO_ALIASES;
  // In a monorepo each package has its own tsconfig with its own `paths`
  // (`@mds/common/*` → `../common/src/*`): a file uses the nearest one.
  const nearest = new Map<string, PathAliases>();
  const aliasesFor = (directory: string): PathAliases => {
    const cached = nearest.get(directory);
    if (cached) return cached;
    const own = readPathAliases(directory);
    const parent = path.dirname(directory);
    const inside = path.relative(root, directory);
    const found = own ?? (inside === '' || inside.startsWith('..') || parent === directory ? rootAliases : aliasesFor(parent));
    nearest.set(directory, found);
    return found;
  };

  const tryFile = (base: string): ts.ResolvedModuleFull | undefined => {
    const candidates = [base, ...RESOLVE_EXTENSIONS.map(([e]) => base + e), ...RESOLVE_EXTENSIONS.map(([e]) => path.join(base, `index${e}`))];
    // `./thing.js` in TypeScript source often means `./thing.ts`.
    const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
    if (stripped !== base) candidates.push(...RESOLVE_EXTENSIONS.map(([e]) => stripped + e));
    for (const candidate of candidates) {
      const hit = known.get(path.resolve(candidate).toLowerCase());
      if (!hit) continue;
      const extension = RESOLVE_EXTENSIONS.find(([e]) => hit.endsWith(e))?.[1] ?? ts.Extension.Ts;
      // `import Card from './Card.vue'` resolves to the component's virtual file.
      return { resolvedFileName: hit, extension, isExternalLibraryImport: false };
    }
    return undefined;
  };

  return (specifier: string, containingFile: string): ts.ResolvedModuleFull | undefined => {
    if (specifier.startsWith('.')) return tryFile(path.resolve(path.dirname(containingFile), specifier));
    const aliases = aliasesFor(path.dirname(path.resolve(containingFile)));
    for (const { prefix, suffix, targets, exact } of aliases.patterns) {
      // A pattern without `*` matches only itself: `@mds/common` is not a prefix of `@mds/common/utils`.
      if (exact ? specifier !== prefix : !specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue;
      const star = specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const target of targets) {
        const hit = tryFile(path.resolve(aliases.baseUrl, target.replace('*', star)));
        if (hit) return hit;
      }
    }
    return aliases.hasBaseUrl ? tryFile(path.resolve(aliases.baseUrl, specifier)) : undefined;
  };
}

interface PathAliases {
  /** What `paths` targets are relative to: `baseUrl`, or the declaring config's folder. */
  baseUrl: string;
  hasBaseUrl: boolean;
  patterns: { prefix: string; suffix: string; targets: string[]; exact: boolean }[];
}

const NO_ALIASES: PathAliases = { baseUrl: '', hasBaseUrl: false, patterns: [] };

/**
 * The `baseUrl` and `paths` of the tsconfig or jsconfig in a folder, if there
 * is one, following `extends` (paths often live in a shared base config).
 * Only compiler options are read: parsing the whole config would expand its
 * `include` globs, walking the entire tree.
 */
function readPathAliases(directory: string): PathAliases | undefined {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const file = path.join(directory, name);
    if (!ts.sys.fileExists(file)) continue;
    const merged = readConfigChain(file, 0);
    if (!merged) continue;
    const baseUrl = merged.baseUrl ?? merged.pathsDir ?? directory;
    const patterns = Object.entries(merged.paths ?? {}).map(([pattern, targets]) => {
      const [prefix, suffix = ''] = pattern.split('*');
      return { prefix: prefix!, suffix, targets, exact: !pattern.includes('*') };
    });
    // TypeScript prefers an exact match, then the longest prefix.
    patterns.sort((a, b) => Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length);
    return { baseUrl, hasBaseUrl: merged.baseUrl !== undefined, patterns };
  }
  return undefined;
}

/** baseUrl (absolute), paths, and the folder of the config that declared the paths. */
function readConfigChain(file: string, depth: number): { baseUrl?: string; paths?: Record<string, string[]>; pathsDir?: string } | undefined {
  if (depth > 5) return undefined;
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error || !read.config) return undefined;
  const directory = path.dirname(file);
  let inherited: { baseUrl?: string; paths?: Record<string, string[]>; pathsDir?: string } = {};
  const parents = Array.isArray(read.config.extends) ? read.config.extends : read.config.extends ? [read.config.extends] : [];
  for (const parent of parents as string[]) {
    // Only relative extends: a package name would mean resolving node_modules.
    if (!parent.startsWith('.')) continue;
    const parentFile = path.resolve(directory, parent.endsWith('.json') ? parent : `${parent}.json`);
    const loaded = readConfigChain(parentFile, depth + 1);
    if (loaded) inherited = { ...inherited, ...stripUndefined(loaded) };
  }
  const { options } = ts.convertCompilerOptionsFromJson(read.config.compilerOptions ?? {}, directory, path.basename(file));
  return {
    ...inherited,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.paths !== undefined ? { paths: options.paths, pathsDir: directory } : {}),
  };
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * @param replace one file's text to use in place of what's on disk (the
 *   codemod's verification re-scans its rewrite this way)
 * @param oldProgram reuse its unchanged source files instead of re-reading them
 */
export function createScanProgram(
  root: string,
  files: string[],
  extra: { replace?: { fileName: string; text: string }; oldProgram?: ts.Program } = {},
): ts.Program {
  const options = scanCompilerOptions();
  const host = ts.createCompilerHost(options);
  const resolve = inMemoryResolver(root, files);
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => ({ resolvedModule: resolve(literal.text, containingFile) }));
  const { replace, oldProgram } = extra;
  const read = host.getSourceFile;
  const target = replace ? path.resolve(replace.fileName).toLowerCase() : undefined;
  host.getSourceFile = (name, languageVersion, ...rest) => {
    const real = realName(name);
    const replaced = target !== undefined && path.resolve(real).toLowerCase() === target;
    if (isSfc(real)) {
      // A Vue or Svelte component: its <script> blocks, everything else blanked.
      const text = replaced ? replace!.text : ts.sys.readFile(real);
      if (text === undefined) return undefined;
      if (!replaced && oldProgram?.getSourceFile(name)) return oldProgram.getSourceFile(name);
      return ts.createSourceFile(name, virtualText(text), languageVersion, true, sfcScriptKind(text));
    }
    if (replaced) {
      const kind = /.tsx$/.test(name) ? ts.ScriptKind.TSX : /.[cm]?ts$/.test(name) ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
      return ts.createSourceFile(name, replace!.text, languageVersion, true, kind);
    }
    return oldProgram?.getSourceFile(name) ?? read.call(host, name, languageVersion, ...rest);
  };
  return ts.createProgram({ rootNames: files.map((f) => programName(path.resolve(root, f))), options, host, oldProgram });
}

/**
 * The name a scanned file has in the TypeScript program. Components get a
 * virtual .ts/.tsx name (TypeScript won't load a .vue file); their real path
 * comes back with `realName`.
 */
export function programName(absolute: string): string {
  return isSfc(absolute) ? virtualName(absolute, ts.sys.readFile(absolute)) : absolute;
}

function scanCompilerOptions(): ts.CompilerOptions {
  return {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    // Only the scanned files: no lib, no @types, nothing from node_modules.
    // Literal types don't depend on them and the scan stays fast.
    noLib: true,
    types: [],
    noResolve: true,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
  };
}

/**
 * Find Flagsmith flag reads in JS/TS files using the TypeScript type checker.
 *
 * The checker resolves a flag name wherever its type is a string literal,
 * which covers inline strings, `const` declarations, string enums,
 * `as const` objects and constants imported from other scanned files,
 * without any pattern matching on source text.
 */
export function scanJavaScript(root: string, files: string[], methods: readonly SdkMethod[] = JS_METHODS): JsScanOutput {
  const out: JsScanOutput = { references: [], dynamic: [], wrappers: [], errors: [] };
  if (files.length === 0) return out;

  const program = createScanProgram(root, files);
  const checker = program.getTypeChecker();
  const loaded = files.map((file) => ({ file, sourceFile: program.getSourceFile(programName(path.resolve(root, file))) }));
  const wrappers = detectWrappers(loaded.flatMap((l) => (l.sourceFile ? [l.sourceFile] : [])), checker, methods);
  const allMethods = [...methods, ...wrappers];
  const wrapperParameters = new Set<ts.Node>(wrappers.map((w) => w.parameter));
  out.wrappers = wrappers.map((w) => ({
    name: w.name,
    read: w.read,
    argIndex: w.argIndex,
    wraps: w.wraps,
    file: toPosix(path.relative(root, realName(w.sourceFile.fileName))),
    line: w.sourceFile.getLineAndCharacterOfPosition(w.parameter.getStart(w.sourceFile)).line + 1,
  }));

  const projectRuntime = openFeatureRuntimeFromPackage(root);
  out.exposureHook = loaded.some((l) => l.sourceFile?.text.includes('FlagsmithExposureHook') ?? false);
  for (const { file, sourceFile } of loaded) {
    if (!sourceFile) {
      out.errors.push({ file, message: 'could not be loaded by the TypeScript compiler' });
      continue;
    }
    const parseErrors = (sourceFile as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
    if (parseErrors.length > 0) {
      out.errors.push({ file, message: `syntax error: ${ts.flattenDiagnosticMessageText(parseErrors[0]!.messageText, ' ')}` });
      // Keep scanning: the parser recovers and most of the file is still usable.
    }

    const posixFile = toPosix(file);
    const language: Language = isSfc(posixFile)
      ? (sfcIsTypeScript(ts.sys.readFile(path.resolve(root, file)) ?? '') ? 'typescript' : 'javascript')
      : /\.[cm]?tsx?$/.test(posixFile) ? 'typescript' : 'javascript';
    for (const site of findReadSites(sourceFile, checker, allMethods)) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(site.node.getStart(sourceFile));
      const snippet = (sourceFile.text.split(/\r?\n/)[line] ?? '').trim().slice(0, 240);
      const base = { file: posixFile, line: line + 1, column: character + 1, snippet, language, method: site.method };
      // Inside a wrapper, forwarding its parameter: its callers are tracked
      // instead. That holds when the parameter's type names the possible
      // flags too (`(feature: Feature) => hasFeature(feature)`): which one is
      // read is the caller's choice, not "any of them".
      const forwarded = site.arg && forwardedParameter(site.arg, checker);
      if (forwarded && wrapperParameters.has(forwarded)) continue;
      if (!site.names) {
        out.dynamic.push({ ...base, expression: (site.arg ?? site.node).getText(sourceFile).slice(0, 200) });
        continue;
      }
      const valueRead = site.read === 'value_or_default' ? 'value' : site.read;
      const compared = valueRead === 'value' || valueRead === 'flag' ? comparisonsFor(site.node, valueRead, checker) : [];
      const typed = openFeatureDetails(site, sourceFile, checker, projectRuntime);
      for (const flag of site.names) {
        out.references.push({ ...base, flag, read: site.read, resolution: site.resolution!, ...(compared.length > 0 ? { compared } : {}), ...typed });
      }
    }
  }
  return out;
}

export function findReadSites(sourceFile: ts.SourceFile, checker: ts.TypeChecker, methods: readonly SdkMethod[] = JS_METHODS): ReadSite[] {
  const byName = new Map<string, SdkMethod[]>();
  for (const m of methods) byName.set(m.name, [...(byName.get(m.name) ?? []), m]);
  const importsFlagsmith = fileImportsFlagsmith(sourceFile);
  const importsOpenFeature = fileOpenFeatureRuntime(sourceFile) !== undefined;

  /** Which of the methods with this name, if any, the call really is. */
  const match = (call: ts.CallExpression, callee: { name: string; receiver?: string }): SdkMethod | undefined => {
    for (const method of byName.get(callee.name) ?? []) {
      if (method.declaration) {
        const declarations = calleeDeclarations(call.expression, checker);
        // Unresolvable (e.g. through an untyped require): trust only names that say "flag".
        if (declarations === undefined ? /flag|feature/i.test(callee.name) : declarations.includes(method.declaration as ts.Declaration)) return method;
        continue;
      }
      if (method.openfeature) {
        // OpenFeature method names are shared by every provider: count them
        // with evidence of OpenFeature itself.
        if (!method.generic || importsOpenFeature || (callee.receiver !== undefined && OPENFEATURE_RECEIVER.test(callee.receiver))) return method;
        continue;
      }
      if (!method.generic || importsFlagsmith || (callee.receiver !== undefined && FLAG_RECEIVER.test(callee.receiver))) return method;
    }
    return undefined;
  };
  const sites: ReadSite[] = [];

  const single = (node: ts.Expression, method: string, read: ReadKind, arg: ts.Expression | undefined, sdk?: SdkMethod) => {
    if (!arg) return;
    const resolved = resolveNames(arg, checker);
    sites.push({ node, method, read, arg, names: resolved?.names, resolution: resolved?.resolution, sdk });
  };

  const list = (call: ts.CallExpression, method: SdkMethod, arg: ts.Expression | undefined) => {
    if (!arg) return;
    const inner = unwrap(arg);
    if (ts.isArrayLiteralExpression(inner)) {
      for (const element of inner.elements) {
        if (ts.isSpreadElement(element)) {
          const tuple = resolveTuple(element.expression, checker);
          sites.push({ node: call, method: method.name, read: method.read, arg: element, names: tuple, resolution: tuple ? 'constant' : undefined });
        } else {
          single(call, method.name, method.read, element);
        }
      }
      return;
    }
    const tuple = resolveTuple(inner, checker);
    sites.push({ node: call, method: method.name, read: method.read, arg, names: tuple, resolution: tuple ? 'constant' : undefined });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = describeCallee(node.expression, sourceFile);
      const method = callee && match(node, callee);
      if (method) {
        const arg = node.arguments[method.argIndex];
        if (method.read === 'flags') list(node, method, arg);
        else single(node, method.name, method.read, arg, method);
      }
    }

    // flagsmith.getAllFlags().checkout_button and getAllFlags()['checkout_button']
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isGetAllFlagsCall(node.expression)) {
      if (ts.isPropertyAccessExpression(node)) {
        sites.push({ node, method: 'getAllFlags', read: 'flag', arg: undefined, names: [node.name.text], resolution: 'literal' });
      } else {
        single(node, 'getAllFlags', 'flag', node.argumentExpression);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return sites;
}

/** Declarations the called function resolves to, or undefined when the checker can't tell. */
function calleeDeclarations(expression: ts.Expression, checker: ts.TypeChecker): ts.Declaration[] | undefined {
  const callee = unwrap(expression);
  const nameNode = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isIdentifier(callee) ? callee : undefined;
  if (!nameNode) return undefined;
  let symbol = checker.getSymbolAtLocation(nameNode);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declarations = symbol?.declarations;
  return declarations && declarations.length > 0 ? declarations : undefined;
}

export interface DetectedWrapper extends SdkMethod {
  wraps: string;
  /** The function's parameter that carries the flag name. */
  parameter: ts.ParameterDeclaration;
  sourceFile: ts.SourceFile;
}

/**
 * Find functions that read a flag named by their own parameter, such as
 * `getFlagsmithHasFeature(key) { return flagsmith.hasFeature(key) }`, and
 * treat calls to them as flag reads. Repeats until nothing new is found, so a
 * wrapper around a wrapper is found too.
 */
export function detectWrappers(sourceFiles: readonly ts.SourceFile[], checker: ts.TypeChecker, base: readonly SdkMethod[] = JS_METHODS): DetectedWrapper[] {
  const wrappers: DetectedWrapper[] = [];
  const known = new Set<ts.Node>();
  for (let round = 0; round < 5; round++) {
    const methods = [...base, ...wrappers];
    let found = false;
    for (const sourceFile of sourceFiles) {
      for (const site of findReadSites(sourceFile, checker, methods)) {
        if (!site.arg) continue;
        const parameter = forwardedParameter(site.arg, checker);
        // A resolved name is a read, unless it's only the type of the
        // function's own parameter (an enum or a union of flag names).
        if (site.names && !parameter) continue;
        const owner = parameter && wrapperOwner(parameter);
        if (!parameter || !owner || known.has(owner.node)) continue;
        known.add(owner.node);
        const fn = parameter.parent as ts.SignatureDeclaration;
        wrappers.push({
          name: owner.name,
          read: site.read,
          argIndex: fn.parameters.indexOf(parameter),
          generic: false,
          declaration: owner.node,
          wraps: site.method,
          parameter,
          sourceFile,
          // The wrapper's own default parameter isn't known, so its calls are
          // checked for type but not inlined from a default.
          ...(site.sdk?.valueType ? { valueType: site.sdk.valueType } : {}),
          ...(site.sdk?.openfeature ? { openfeature: true, runtime: site.sdk.runtime ?? fileOpenFeatureRuntime(sourceFile) } : {}),
        });
        found = true;
      }
    }
    if (!found) break;
  }
  return wrappers;
}

/** The parameter an SDK read's flag-name argument is, when it is exactly one. */
function forwardedParameter(arg: ts.Expression, checker: ts.TypeChecker): ts.ParameterDeclaration | undefined {
  const inner = unwrap(arg);
  if (!ts.isIdentifier(inner)) return undefined;
  const declaration = checker.getSymbolAtLocation(inner)?.valueDeclaration;
  return declaration && ts.isParameter(declaration) && ts.isIdentifier(declaration.name) ? declaration : undefined;
}

/** The name callers use for the function that owns `parameter`, and the node their calls resolve to. */
function wrapperOwner(parameter: ts.ParameterDeclaration): { name: string; node: ts.Node } | undefined {
  const fn = parameter.parent;
  if (ts.isFunctionDeclaration(fn) && fn.name) return { name: fn.name.text, node: fn };
  if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) return { name: fn.name.text, node: fn };
  if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
    const holder = fn.parent;
    if ((ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder)) && ts.isIdentifier(holder.name)) {
      return { name: holder.name.text, node: holder };
    }
  }
  return undefined;
}

/** The method name being called and the text of what it's called on. */
function describeCallee(expression: ts.Expression, sourceFile: ts.SourceFile): { name: string; receiver?: string } | undefined {
  const callee = unwrap(expression);
  if (ts.isIdentifier(callee)) return { name: callee.text };
  if (ts.isPropertyAccessExpression(callee)) {
    return { name: callee.name.text, receiver: callee.expression.getText(sourceFile) };
  }
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return { name: callee.argumentExpression.text, receiver: callee.expression.getText(sourceFile) };
  }
  return undefined;
}

function isGetAllFlagsCall(expression: ts.Expression): boolean {
  const inner = unwrap(expression);
  if (!ts.isCallExpression(inner)) return false;
  const callee = unwrap(inner.expression);
  return (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getAllFlags')
    || (ts.isIdentifier(callee) && callee.text === 'getAllFlags');
}

/** Resolve an argument to the flag name(s) it can hold, or undefined if it can't be known. */
export function resolveNames(arg: ts.Expression, checker: ts.TypeChecker): { names: string[]; resolution: Resolution } | undefined {
  const expression = unwrap(arg);
  if (ts.isStringLiteralLike(expression)) return { names: [expression.text], resolution: 'literal' };

  const type = checker.getTypeAtLocation(expression);
  if (type.isStringLiteral()) return { names: [type.value], resolution: 'constant' };
  if (type.isUnion() && type.types.length > 0 && type.types.every((t) => t.isStringLiteral())) {
    const names = [...new Set(type.types.map((t) => (t as ts.StringLiteralType).value))].sort();
    return { names, resolution: names.length === 1 ? 'constant' : 'union' };
  }
  return undefined;
}

function resolveTuple(expression: ts.Expression, checker: ts.TypeChecker): string[] | undefined {
  const type = checker.getTypeAtLocation(expression);
  if (!checker.isTupleType(type)) return undefined;
  const members = checker.getTypeArguments(type as ts.TypeReference);
  if (!members.every((t) => t.isStringLiteral())) return undefined;
  return members.map((t) => (t as ts.StringLiteralType).value);
}

/** The expected type, literal default and provider of an OpenFeature read. */
function openFeatureDetails(site: ReadSite, sourceFile: ts.SourceFile, checker: ts.TypeChecker, projectRuntime: OpenFeatureRuntime | undefined) {
  const method = site.sdk;
  if (!method?.openfeature) return {};
  const found = method.runtime ?? fileOpenFeatureRuntime(sourceFile) ?? projectRuntime ?? 'js';
  const out: { runtime: OpenFeatureRuntime; expects?: SdkMethod['valueType']; fallback?: string | number | boolean | null } = { runtime: found === 'python' ? 'js' : found };
  if (method.valueType) out.expects = method.valueType;
  if (method.defaultIndex !== undefined && ts.isCallExpression(site.node)) {
    const arg = site.node.arguments[method.defaultIndex];
    const literal = arg && literalOf(arg, checker);
    if (literal) out.fallback = literal.value;
  }
  return out;
}

/** Which provider a file's OpenFeature imports imply: web or node, `js` when it can't tell. */
export function fileOpenFeatureRuntime(sourceFile: ts.SourceFile): OpenFeatureRuntime | undefined {
  const found = new Set<OpenFeatureRuntime>();
  const check = (specifier: string) => {
    const match = JS_OPENFEATURE_MODULES.find(([pattern]) => pattern.test(specifier));
    if (match) found.add(match[1]);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      check(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)
      && ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      check((node.arguments[0] as ts.StringLiteralLike).text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const specific = [...found].filter((r) => r !== 'js');
  if (specific.length === 1) return specific[0];
  return found.size > 0 ? 'js' : undefined;
}

/** The provider a project depends on, from its package.json, when there's exactly one. */
function openFeatureRuntimeFromPackage(root: string): OpenFeatureRuntime | undefined {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    const web = '@openfeature/flagsmith-client-provider' in deps;
    const node = '@openfeature/flagsmith-provider' in deps;
    return web === node ? undefined : web ? 'web' : 'node';
  } catch {
    return undefined;
  }
}

function fileImportsFlagsmith(sourceFile: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (JS_FLAGSMITH_MODULE.test(node.moduleSpecifier.text)) found = true;
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const arg = node.arguments[0]!;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isImport) && ts.isStringLiteralLike(arg) && JS_FLAGSMITH_MODULE.test(arg.text)) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Strip parentheses, `as`, `satisfies`, `!` and `<T>` casts, which don't change the value. */
export function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}
