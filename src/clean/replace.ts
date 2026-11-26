import ts from 'typescript';
import type { ResolvedState } from '../analyze/classify.js';
import type { FeatureStateValue } from '../flagsmith/types.js';
import { possibleOutcomes } from '../analyze/mismatch.js';
import { fileOpenFeatureRuntime, unwrap, type ReadSite } from '../scan/js-scanner.js';
import { literalOf } from '../scan/js-usage.js';
import type { Constants } from './constants.js';
import { listElementRange, statementRange, type TextEdit } from './edits.js';

/** A read the codemod won't rewrite, with why. The flag can't be fully removed until it's handled. */
export interface Refusal {
  line: number;
  reason: string;
  snippet: string;
}

export interface ReplaceResult {
  edits: TextEdit[];
  refusals: Refusal[];
  /** Follow-ups that don't block, e.g. a flag name left in a shared list constant. */
  notes: string[];
}

const FLAG_PROPERTIES = new Set(['enabled', 'value']);

/**
 * Phase 1: turn every read of `flag` into the value it always has, as a
 * marker the simplifier can fold. Variables holding the read are followed
 * through the type checker and inlined, so the variable disappears too.
 */
export function replaceReads(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  sites: ReadSite[],
  flag: string,
  state: ResolvedState,
  constants: Constants,
): ReplaceResult {
  const edits: TextEdit[] = [];
  const refusals: Refusal[] = [];
  const notes: string[] = [];

  const refuse = (node: ts.Node, reason: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    refusals.push({ line: line + 1, reason, snippet: (sourceFile.text.split(/\r?\n/)[line] ?? '').trim() });
  };
  const remove = (range: { start: number; end: number }) => edits.push({ ...range, text: '' });

  const propertyValue = (name: string): FeatureStateValue => (name === 'enabled' ? state.enabled : state.value);

  /**
   * Replace an expression that always evaluates to `value`. If it initialises
   * a `const`, inline the constant into its uses and drop the declaration.
   */
  const replaceWithConstant = (expression: ts.Expression, value: FeatureStateValue): void => {
    const outer = climb(expression);
    const declaration = outer.parent;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer === outer && ts.isIdentifier(declaration.name) && isRemovableConst(declaration)) {
      const references = referencesTo(sourceFile, checker, declaration.name);
      if (references.every((r) => !isExported(r))) {
        for (const reference of references) {
          const marker = constants.marker(value);
          if (ts.isShorthandPropertyAssignment(reference.parent)) {
            edits.push({ start: reference.getStart(sourceFile), end: reference.end, text: `${reference.text}: ${marker}` });
          } else {
            edits.push({ start: reference.getStart(sourceFile), end: reference.end, text: marker });
          }
        }
        removeDeclaration(declaration);
        return;
      }
    }
    edits.push({ start: outer.getStart(sourceFile), end: outer.end, text: constants.marker(value) });
  };

  const removeDeclaration = (declaration: ts.VariableDeclaration) => {
    const list = declaration.parent as ts.VariableDeclarationList;
    if (list.declarations.length === 1 && ts.isVariableStatement(list.parent)) remove(statementRange(sourceFile, list.parent));
    else remove(listElementRange(sourceFile, list.declarations, list.declarations.indexOf(declaration)));
  };

  /** `x.enabled`, `x?.value`, `x['value']` → the property name, else undefined. */
  const flagProperty = (target: ts.Expression): { access: ts.Expression; name: string } | undefined => {
    const parent = target.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === target && FLAG_PROPERTIES.has(parent.name.text)) {
      return { access: parent, name: parent.name.text };
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === target && ts.isStringLiteralLike(parent.argumentExpression) && FLAG_PROPERTIES.has(parent.argumentExpression.text)) {
      return { access: parent, name: parent.argumentExpression.text };
    }
    return undefined;
  };

  /** Rewrite uses of a value that is a flag object (`{ enabled, value }`). Returns false if any use can't be. */
  const rewriteFlagObjectUses = (uses: ts.Expression[], context: ts.Node): boolean => {
    const planned: { access: ts.Expression; name: string }[] = [];
    for (const use of uses) {
      const property = flagProperty(climb(use));
      if (!property) {
        refuse(use, `the flag object is used as a whole (\`${use.parent.getText(sourceFile).slice(0, 60)}\`), not just .enabled or .value`);
        return false;
      }
      planned.push(property);
    }
    for (const { access, name } of planned) replaceWithConstant(access, propertyValue(name));
    void context;
    return true;
  };

  const handleFlagObject = (site: ReadSite) => {
    const outer = climb(site.node);
    const direct = flagProperty(outer);
    if (direct) return replaceWithConstant(direct.access, propertyValue(direct.name));

    const declaration = outer.parent;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer === outer) {
      if (ts.isIdentifier(declaration.name)) {
        if (!isRemovableConst(declaration)) return refuse(outer, 'the flag object is stored in a variable that is exported or reassigned');
        const uses = referencesTo(sourceFile, checker, declaration.name);
        if (rewriteFlagObjectUses(uses, declaration)) removeDeclaration(declaration);
        return;
      }
      if (ts.isObjectBindingPattern(declaration.name)) {
        const planned: { name: ts.Identifier; property: string }[] = [];
        for (const element of declaration.name.elements) {
          const property = (element.propertyName ?? element.name).getText(sourceFile);
          if (!FLAG_PROPERTIES.has(property) || !ts.isIdentifier(element.name) || element.dotDotDotToken) {
            return refuse(element, `destructures "${property}" from the flag, which flagsweep doesn't inline`);
          }
          planned.push({ name: element.name, property });
        }
        for (const { name, property } of planned) {
          for (const use of referencesTo(sourceFile, checker, name)) replaceWithConstant(use, propertyValue(property));
        }
        removeDeclaration(declaration);
        return;
      }
    }
    refuse(outer, 'the flag object is used in a way flagsweep can\'t rewrite');
  };

  const handleFlagList = (site: ReadSite) => {
    const call = site.node as ts.CallExpression;
    const element = site.arg;
    const list = call.arguments[0] && unwrap(call.arguments[0]);
    const inLiteralList = element && list && ts.isArrayLiteralExpression(list) && list.elements.includes(element);
    const outer = climb(call);
    const declaration = outer.parent;

    let removeWholeStatement = false;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer === outer) {
      if (ts.isObjectBindingPattern(declaration.name)) {
        const pattern = declaration.name;
        const index = pattern.elements.findIndex((e) => (e.propertyName ?? e.name).getText(sourceFile).replace(/^['"]|['"]$/g, '') === flag);
        if (index >= 0) {
          const binding = pattern.elements[index]!;
          if (!ts.isIdentifier(binding.name)) return refuse(binding, 'nested destructuring of the flag object');
          if (!rewriteFlagObjectUses(referencesTo(sourceFile, checker, binding.name), binding)) return;
          const remainingBindings = pattern.elements.length - 1;
          const remainingNames = inLiteralList ? (list as ts.ArrayLiteralExpression).elements.length - 1 : 1;
          if (remainingBindings === 0 && remainingNames === 0) removeWholeStatement = true;
          else remove(listElementRange(sourceFile, pattern.elements, index));
        }
      } else if (ts.isIdentifier(declaration.name)) {
        // const flags = useFlags([...]); flags.my_flag.enabled
        for (const use of referencesTo(sourceFile, checker, declaration.name)) {
          const parent = climb(use).parent;
          const named = (ts.isPropertyAccessExpression(parent) && parent.name.text === flag)
            || (ts.isElementAccessExpression(parent) && ts.isStringLiteralLike(parent.argumentExpression) && parent.argumentExpression.text === flag);
          if (named && !rewriteFlagObjectUses([parent as ts.Expression], parent)) return;
        }
      }
    }

    if (removeWholeStatement) {
      removeDeclaration(declaration as ts.VariableDeclaration);
    } else if (inLiteralList) {
      const elements = (list as ts.ArrayLiteralExpression).elements;
      remove(listElementRange(sourceFile, elements, elements.indexOf(element as ts.Expression)));
    } else {
      notes.push(`line ${sourceFile.getLineAndCharacterOfPosition(call.getStart(sourceFile)).line + 1}: "${flag}" comes from a shared list (${element?.getText(sourceFile) ?? 'argument'}); remove it there.`);
    }
  };

  /**
   * An OpenFeature typed read: what the provider resolves the state to, or
   * the call's own default when it falls back, as measured for each provider.
   */
  const handleTypedRead = (site: ReadSite) => {
    const method = site.sdk;
    const call = site.node;
    if (!method?.valueType || !ts.isCallExpression(call)) return refuse(call, 'a typed read through a wrapper; its default is not known, so rewrite it by hand');
    const runtime = method.runtime ?? fileOpenFeatureRuntime(sourceFile) ?? 'js';
    const outer = climb(call);
    // The server SDK's reads return promises (the web SDK's don't): only an
    // awaited one can be replaced by its value.
    const awaited = ts.isAwaitExpression(climbParens(call).parent);
    if (runtime === 'node' && !awaited) return refuse(call, 'the server SDK returns a promise here, which is used without await');
    if (runtime === 'js' && !awaited && !isHookCall(call)) {
      return refuse(call, "this file's imports don't say whether it uses the server SDK (a promise) or the web SDK (a value)");
    }
    const outcomes = possibleOutcomes(method.valueType, state, runtime);
    const key = (o: (typeof outcomes)[number]) => JSON.stringify(o ?? null);
    if (new Set(outcomes.map(key)).size > 1) {
      return refuse(call, "the Node and web providers resolve this value differently, and this file's imports don't say which one it uses");
    }
    const outcome = outcomes[0];
    if (outcome) {
      if (outcome.value !== null && typeof outcome.value === 'object') return refuse(call, 'the flag holds a JSON object; inline it by hand');
      return replaceWithConstant(outer, outcome.value as FeatureStateValue);
    }
    const fallback = method.defaultIndex !== undefined ? call.arguments[method.defaultIndex] : undefined;
    if (!fallback) return refuse(call, 'the read falls back to its default, but it has none');
    const literal = literalOf(fallback, checker);
    if (literal) return replaceWithConstant(outer, literal.value);
    edits.push({ start: outer.getStart(sourceFile), end: outer.end, text: `(${fallback.getText(sourceFile)})` });
  };

  for (const site of sites) {
    if (!site.names?.includes(flag)) continue;
    if (site.names.length > 1) {
      refuse(site.node, `the flag name could be any of ${site.names.join(', ')}; rewrite it by hand`);
      continue;
    }
    switch (site.read) {
      case 'enabled':
        replaceWithConstant(site.node, state.enabled);
        break;
      case 'value':
        replaceWithConstant(site.node, state.value);
        break;
      case 'flag':
        handleFlagObject(site);
        break;
      case 'flags':
        handleFlagList(site);
        break;
      case 'value_or_default':
        handleTypedRead(site);
        break;
      case 'exposure': {
        const outer = climb(site.node);
        if (ts.isExpressionStatement(outer.parent)) remove(statementRange(sourceFile, outer.parent));
        else refuse(outer, 'exposure tracking is used as a value');
        break;
      }
    }
  }

  return { edits, refusals, notes };
}

/** Move up through wrappers that don't change the value: parentheses, await, casts. */
function climb(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current.parent) || ts.isAwaitExpression(current.parent) || ts.isAsExpression(current.parent)
    || ts.isNonNullExpression(current.parent) || ts.isSatisfiesExpression(current.parent)
  ) {
    current = current.parent as ts.Expression;
  }
  return current;
}

function climbParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  return current;
}

function isHookCall(call: ts.CallExpression): boolean {
  return ts.isIdentifier(call.expression) && /^use[A-Z]/.test(call.expression.text);
}

function isRemovableConst(declaration: ts.VariableDeclaration): boolean {
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return false;
  const statement = list.parent;
  return !(ts.isVariableStatement(statement) && statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isExported(identifier: ts.Identifier): boolean {
  return ts.isExportSpecifier(identifier.parent);
}

/** Identifiers in this file that refer to the same symbol as `name`, excluding the declaration itself. */
export function referencesTo(sourceFile: ts.SourceFile, checker: ts.TypeChecker, name: ts.Identifier): ts.Identifier[] {
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return [];
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text) {
      const target = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      if (target === symbol) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}
