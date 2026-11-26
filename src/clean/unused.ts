import ts from 'typescript';
import { applyEdits, listRemovalRanges, statementRange, type TextEdit } from './edits.js';
import { parse } from './simplify.js';

/**
 * Phase 3: remove imports, `require`s and file-local constants that the
 * rewrite left unused.
 *
 * A binding is removed only when it was used before the rewrite and is no
 * longer used after it, so the codemod never deletes anything that was
 * already unused or that it didn't make unused.
 */
export function removeNewlyUnused(before: string, after: string, fileName: string): { text: string; removed: string[] } {
  const usesBefore = identifierCounts(parse(before, fileName));
  const sourceFile = parse(after, fileName);
  const usesAfter = identifierCounts(sourceFile);
  const orphaned = (name: ts.Identifier) => (usesBefore.get(name.text) ?? 0) > 0 && (usesAfter.get(name.text) ?? 0) === 0;

  const edits: TextEdit[] = [];
  const removed: string[] = [];

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && !statement.importClause.isTypeOnly) {
      planImport(sourceFile, statement, orphaned, edits, removed);
    } else if (ts.isVariableStatement(statement) && !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      planVariables(sourceFile, statement, orphaned, edits, removed);
    }
  }
  return { text: edits.length > 0 ? applyEdits(after, edits) : after, removed };
}

function planImport(sourceFile: ts.SourceFile, statement: ts.ImportDeclaration, orphaned: (n: ts.Identifier) => boolean, edits: TextEdit[], removed: string[]): void {
  const clause = statement.importClause!;
  const defaultGone = clause.name !== undefined && orphaned(clause.name);
  const bindings = clause.namedBindings;
  const named = bindings && ts.isNamedImports(bindings) ? bindings.elements : undefined;
  const namespaceGone = bindings !== undefined && ts.isNamespaceImport(bindings) && orphaned(bindings.name);
  const namedGone = new Set(named ? named.map((e, i) => (orphaned(e.name) ? i : -1)).filter((i) => i >= 0) : []);

  const keepsDefault = clause.name !== undefined && !defaultGone;
  const keepsBindings = bindings !== undefined && (ts.isNamespaceImport(bindings) ? !namespaceGone : namedGone.size < named!.length);
  if (!defaultGone && !namespaceGone && namedGone.size === 0) return;

  const what = [
    ...(defaultGone ? [clause.name!.text] : []),
    ...(namespaceGone ? [(bindings as ts.NamespaceImport).name.text] : []),
    ...[...namedGone].map((i) => named![i]!.name.text),
  ];
  removed.push(...what.map((w) => `import ${w}`));

  if (!keepsDefault && !keepsBindings) {
    edits.push({ ...statementRange(sourceFile, statement), text: '' });
    return;
  }
  if (defaultGone) {
    // `Default, { a }` → `{ a }`
    edits.push({ start: clause.name!.getStart(sourceFile), end: bindings!.getStart(sourceFile), text: '' });
  }
  if (keepsDefault && bindings && !keepsBindings) {
    // `Default, { a }` → `Default`
    edits.push({ start: clause.name!.end, end: bindings.end, text: '' });
    return;
  }
  if (named && namedGone.size > 0) {
    for (const range of listRemovalRanges(sourceFile, named, namedGone) ?? []) edits.push({ ...range, text: '' });
  }
}

function planVariables(sourceFile: ts.SourceFile, statement: ts.VariableStatement, orphaned: (n: ts.Identifier) => boolean, edits: TextEdit[], removed: string[]): void {
  const declarations = statement.declarationList.declarations;
  if (!(statement.declarationList.flags & ts.NodeFlags.Const)) return;

  const gone = new Set<number>();
  declarations.forEach((declaration, index) => {
    const init = declaration.initializer && unwrapParens(declaration.initializer);
    const isRequire = init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require';
    const isStringConstant = init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init));

    if (ts.isIdentifier(declaration.name) && (isRequire || isStringConstant) && orphaned(declaration.name)) {
      gone.add(index);
      removed.push(isRequire ? `require ${declaration.name.text}` : `const ${declaration.name.text}`);
      return;
    }
    if (ts.isObjectBindingPattern(declaration.name) && isRequire) {
      const elements = declaration.name.elements;
      const unused = new Set(elements.map((e, i) => (ts.isIdentifier(e.name) && orphaned(e.name) ? i : -1)).filter((i) => i >= 0));
      if (unused.size === 0) return;
      for (const i of unused) removed.push(`require ${(elements[i]!.name as ts.Identifier).text}`);
      if (unused.size === elements.length) gone.add(index);
      else for (const range of listRemovalRanges(sourceFile, elements, unused) ?? []) edits.push({ ...range, text: '' });
    }
  });

  if (gone.size === 0) return;
  const ranges = listRemovalRanges(sourceFile, declarations, gone);
  if (!ranges) edits.push({ ...statementRange(sourceFile, statement), text: '' });
  else for (const range of ranges) edits.push({ ...range, text: '' });
}

/**
 * How often each name appears, not counting the places that declare it.
 * Over-counting (a property named like an import) only means less gets
 * removed, which is the safe direction.
 */
function identifierCounts(sourceFile: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !isDeclarationName(node)) counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return counts;
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return true;
  if (ts.isImportSpecifier(parent)) return true;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  return false;
}

function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}
