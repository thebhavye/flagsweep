import ts from 'typescript';
import type { ReadKind } from './catalog.js';
import type { Comparison, Literal } from './types.js';

/**
 * Literals the code compares a flag's value with, following the value
 * through `const` variables, `.value` on flag objects and destructuring:
 *
 *   getValue('plan') === 'pro'
 *   const flag = useExperiment('checkout_button'); flag?.value === 'buy_now'
 *   const { value } = flags.getFlag('theme'); switch (value) { case 'dark': … }
 *   ['a', 'b'].includes(getValue('region'))
 *
 * Only certain comparisons are recorded: the other side must be a literal,
 * or a name the type checker knows is exactly one literal. Anything else
 * (a comparison with a variable, a `let` that's reassigned) is left out, so
 * the audit never reports a mismatch it can't prove.
 */
export function comparisonsFor(node: ts.Expression, read: ReadKind, checker: ts.TypeChecker): Comparison[] {
  const sourceFile = node.getSourceFile();
  const values: { node: ts.Expression; subject?: 'variant' }[] = [];
  if (read === 'value') {
    for (const use of [node, ...aliasUses(node, checker, sourceFile)]) values.push({ node: use });
  } else if (read === 'flag') {
    for (const flag of [node, ...aliasUses(node, checker, sourceFile)]) {
      for (const property of ['value', 'variant'] as const) {
        const subject = property === 'variant' ? property : undefined;
        const access = propertyAccess(flag, property);
        if (access) for (const use of [access, ...aliasUses(access, checker, sourceFile)]) values.push({ node: use, subject });
        for (const use of destructured(flag, property, checker, sourceFile)) values.push({ node: use, subject });
      }
    }
  }

  const out: Comparison[] = [];
  const seen = new Set<string>();
  let subject: 'variant' | undefined;
  const add = (value: Literal, semantics: Comparison['semantics'], at: ts.Node) => {
    const line = sourceFile.getLineAndCharacterOfPosition(at.getStart(sourceFile)).line + 1;
    const key = JSON.stringify([value, semantics, line, subject]);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ value, semantics, line, ...(subject ? { subject } : {}) });
  };

  for (const value of values) {
    subject = value.subject;
    const outer = climb(value.node);
    const parent = outer.parent;
    if (ts.isBinaryExpression(parent) && EQUALITY.has(parent.operatorToken.kind)) {
      const other = parent.left === outer ? parent.right : parent.left;
      const literal = literalOf(other, checker);
      if (literal !== undefined) add(literal.value, STRICT.has(parent.operatorToken.kind) ? 'strict' : 'loose', parent);
    } else if (ts.isSwitchStatement(parent) && parent.expression === outer) {
      for (const clause of parent.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const literal = literalOf(clause.expression, checker);
        if (literal !== undefined) add(literal.value, 'strict', clause);
      }
    } else if (ts.isCallExpression(parent) && parent.arguments[0] === outer && parent.arguments.length === 1) {
      // ['a', 'b'].includes(value)
      const callee = unwrapValue(parent.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'includes') {
        const list = unwrapValue(callee.expression);
        if (ts.isArrayLiteralExpression(list)) {
          const literals = list.elements.map((e) => literalOf(e, checker));
          if (literals.every((l) => l !== undefined)) for (const l of literals) add(l!.value, 'strict', parent);
        }
      }
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

const STRICT = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const EQUALITY = new Set([...STRICT, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

/** The literal an expression is, or undefined when it isn't certainly one. */
export function literalOf(expression: ts.Expression, checker: ts.TypeChecker): { value: Literal } | undefined {
  const e = unwrapValue(expression);
  if (ts.isStringLiteralLike(e)) return { value: e.text };
  if (ts.isNumericLiteral(e)) return { value: Number(e.text) };
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
    return { value: -Number(e.operand.text) };
  }
  if (e.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
  if (e.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
  if (e.kind === ts.SyntaxKind.NullKeyword) return { value: null };
  if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return undefined;
  // A constant, enum member or `as const` property: trust the checker only
  // when the type is exactly one literal.
  const type = checker.getTypeAtLocation(e);
  if (type.isStringLiteral()) return { value: type.value };
  if (type.isNumberLiteral()) return { value: type.value };
  if (type.flags & ts.TypeFlags.BooleanLiteral) return { value: (type as { intrinsicName?: string }).intrinsicName === 'true' };
  return undefined;
}

/** `x.value` or `x?.value` (or `.variant`) directly on the expression. */
function propertyAccess(expression: ts.Expression, property: string): ts.Expression | undefined {
  const outer = climb(expression);
  const parent = outer.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === outer && parent.name.text === property) return parent;
  if (ts.isElementAccessExpression(parent) && parent.expression === outer && ts.isStringLiteralLike(parent.argumentExpression) && parent.argumentExpression.text === property) {
    return parent;
  }
  return undefined;
}

/** `const { value } = flag` or `const { value: theme } = flag`: uses of that binding. */
function destructured(expression: ts.Expression, property: string, checker: ts.TypeChecker, sourceFile: ts.SourceFile): ts.Expression[] {
  const outer = climb(expression);
  const declaration = outer.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== outer || !isConst(declaration)) return [];
  if (!ts.isObjectBindingPattern(declaration.name)) return [];
  const out: ts.Expression[] = [];
  for (const element of declaration.name.elements) {
    const key = element.propertyName ?? element.name;
    if (!ts.isIdentifier(key) || key.text !== property || !ts.isIdentifier(element.name) || element.dotDotDotToken) continue;
    out.push(...usesOf(element.name, checker, sourceFile));
  }
  return out;
}

/** When the expression initialises a `const`, every use of that constant. */
function aliasUses(expression: ts.Expression, checker: ts.TypeChecker, sourceFile: ts.SourceFile): ts.Expression[] {
  const outer = climb(expression);
  const declaration = outer.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== outer || !ts.isIdentifier(declaration.name) || !isConst(declaration)) return [];
  return usesOf(declaration.name, checker, sourceFile);
}

function usesOf(name: ts.Identifier, checker: ts.TypeChecker, sourceFile: ts.SourceFile): ts.Expression[] {
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return [];
  const uses: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && checker.getSymbolAtLocation(node) === symbol) {
      // `{ value }` shorthand in an object literal is a use too, but not a comparison; skip it.
      if (!ts.isShorthandPropertyAssignment(node.parent)) uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uses;
}

function isConst(declaration: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
}

/** Outward through wrappers that don't change the value: parentheses, casts, `!`, `await`. */
function climb(expression: ts.Expression): ts.Expression {
  let current: ts.Expression = expression;
  for (;;) {
    const parent = current.parent;
    if (
      ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)
      || ts.isNonNullExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isAwaitExpression(parent)
    ) {
      current = parent;
      continue;
    }
    return current;
  }
}

function unwrapValue(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}
