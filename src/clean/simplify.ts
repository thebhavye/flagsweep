import ts from 'typescript';
import type { FeatureStateValue } from '../flagsmith/types.js';
import { truthy, type Constants } from './constants.js';
import { applyEdits, indentationAt, outermost, statementRange, type TextEdit } from './edits.js';

const MAX_PASSES = 100;

/**
 * Phase 2: fold everything that became constant because of the markers.
 *
 * Each pass parses the text, collects rewrites for the outermost foldable
 * nodes and applies them; passes repeat until nothing changes. Only
 * expressions involving a marker are folded, so code the flag never touched
 * keeps its exact text.
 */
export function simplify(text: string, fileName: string, constants: Constants): string {
  let current = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const sourceFile = parse(current, fileName);
    const edits = collect(sourceFile, constants);
    if (edits.length === 0) return current;
    current = applyEdits(current, outermost(edits));
  }
  throw new Error(`simplification of ${fileName} did not settle after ${MAX_PASSES} passes`);
}

export function parse(text: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
}

export function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  // Plain .js often contains JSX in React projects; the JSX parser accepts all valid JS too.
  return ts.ScriptKind.JSX;
}

function collect(sourceFile: ts.SourceFile, constants: Constants): TextEdit[] {
  const edits: TextEdit[] = [];
  const replace = (node: ts.Node, replacement: string) => edits.push({ start: node.getStart(sourceFile), end: node.end, text: replacement });
  const src = (node: ts.Node) => node.getText(sourceFile);

  /**
   * Replace `node` with one of its parts. When the part started on a later,
   * deeper-indented line, its lines move left by the difference so the result
   * sits where the old expression did:
   *   {flag && (            <Row>
   *     <Row>          →       ...
   *       ...                </Row>
   */
  const keep = (node: ts.Node, part: ts.Node, wrap?: (s: string) => string) => {
    // `('new')` left by folding `(flag ? 'new' : 'old')`: when what remains is
    // a simple value on one line, the grouping parentheses go too. Never for
    // object literals (`() => ({...})` needs them) or multi-line JSX after
    // `return`, where they prevent automatic semicolon insertion.
    const parent = node.parent;
    const simple = ts.isStringLiteralLike(part) || ts.isNumericLiteral(part) || ts.isIdentifier(part)
      || ts.isPropertyAccessExpression(part) || ts.isCallExpression(part)
      || part.kind === ts.SyntaxKind.TrueKeyword || part.kind === ts.SyntaxKind.FalseKeyword || part.kind === ts.SyntaxKind.NullKeyword;
    if (!wrap && simple && ts.isParenthesizedExpression(parent) && !src(part).includes('\n')
      && !(ts.isNumericLiteral(part) && ts.isPropertyAccessExpression(parent.parent))) {
      replace(parent, src(part));
      return;
    }
    // The kept part brings its own parentheses, `(c ? ({...}) : y)`: one pair is enough.
    if (!wrap && ts.isParenthesizedExpression(part) && ts.isParenthesizedExpression(parent)) {
      replace(parent, src(part));
      return;
    }
    const text = sourceFile.text;
    const nodeStart = node.getStart(sourceFile);
    const partStart = part.getStart(sourceFile);
    let body = src(part);
    if (text.slice(nodeStart, partStart).includes('\n') && !spansMultilineTemplate(part)) {
      const from = indentationAt(text, partStart).length;
      const to = indentationAt(text, nodeStart).length;
      const shift = from - to;
      if (shift > 0) {
        body = body.split('\n').map((line, i) => {
          if (i === 0) return line;
          const leading = /^[ \t]*/.exec(line)![0].length;
          return line.slice(Math.min(shift, leading));
        }).join('\n');
      }
    }
    replace(node, wrap ? wrap(body) : body);
  };

  /** A value the codemod introduced, seen through parentheses. */
  const known = (expression: ts.Expression): { value: FeatureStateValue } | undefined => {
    const inner = stripParens(expression);
    return ts.isIdentifier(inner) ? constants.lookup(inner.text) : undefined;
  };

  const visit = (node: ts.Node): boolean => {
    // Returns true when a rule fired, so children aren't visited this pass.
    if (ts.isParenthesizedExpression(node) && ts.isIdentifier(node.expression) && constants.lookup(node.expression.text)) {
      replace(node, node.expression.text);
      return true;
    }

    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const operand = known(node.operand);
      if (operand) {
        replace(node, constants.marker(!truthy(operand.value)));
        return true;
      }
    }

    if (ts.isBinaryExpression(node)) {
      const fired = foldBinary(node);
      if (fired) return true;
    }

    if (ts.isConditionalExpression(node)) {
      const condition = known(node.condition);
      if (condition) {
        const chosen = truthy(condition.value) ? node.whenTrue : node.whenFalse;
        keep(node, chosen, needsParens(chosen, node) ? (s) => `(${s})` : undefined);
        return true;
      }
    }

    if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      const inner = stripParens(node.expression);
      const value = known(inner);
      if (value && (typeof value.value === 'boolean' || value.value === null)) {
        // React renders nothing for booleans and null.
        edits.push(jsxChildRemoval(sourceFile, node));
        return true;
      }
      if (ts.isJsxElement(inner) || ts.isJsxSelfClosingElement(inner) || ts.isJsxFragment(inner)) {
        // `{cond && <X/>}` folded to `{<X/>}`: the braces are now just noise.
        keep(node, inner);
        return true;
      }
    }

    // text={'Sale!'} → text="Sale!", as a person would write it.
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      const value = known(node.initializer.expression);
      if (value && typeof value.value === 'string' && !/["\\\n\r{}&<>]/.test(value.value)) {
        replace(node.initializer, JSON.stringify(value.value));
        return true;
      }
    }

    if (ts.isExpressionStatement(node) && known(node.expression)) {
      // A bare constant left as a statement does nothing.
      edits.push({ ...statementRange(sourceFile, node), text: '' });
      return true;
    }

    if (ts.isIfStatement(node)) {
      const condition = known(node.expression);
      if (condition) {
        edits.push(spliceIf(sourceFile, node, truthy(condition.value) ? node.thenStatement : node.elseStatement));
        return true;
      }
    }

    ts.forEachChild(node, (child) => {
      visit(child);
    });
    return false;
  };

  /** Fold `&&`, `||`, `??` and comparisons involving a marker. */
  const foldBinary = (node: ts.BinaryExpression): boolean => {
    const op = node.operatorToken.kind;
    const left = known(node.left);
    const right = known(node.right);

    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      if (left) {
        const keepLeft = op === ts.SyntaxKind.AmpersandAmpersandToken ? !truthy(left.value)
          : op === ts.SyntaxKind.BarBarToken ? truthy(left.value)
            : left.value !== null;
        keep(node, keepLeft ? node.left : node.right);
        return true;
      }
      if (right && op !== ts.SyntaxKind.QuestionQuestionToken) {
        const isAnd = op === ts.SyntaxKind.AmpersandAmpersandToken;
        const identity = isAnd ? truthy(right.value) : !truthy(right.value);
        // `x && true && y` behaves exactly like `x && y` (and `x || false || y`
        // like `x || y`): the inner result only decides whether to go on.
        const parent = node.parent;
        const leftOfSameOperator = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === op;
        if (identity && (leftOfSameOperator || inBooleanContext(node))) {
          keep(node, node.left); // x && true → x, x || false → x
          return true;
        }
        // Elsewhere a known right side only folds where just truthiness matters.
        if (!identity && inBooleanContext(node) && isPure(node.left)) {
          keep(node, node.right); // x && false → false, x || true → true
          return true;
        }
      }
      return false;
    }

    const equality = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
      || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
    if (equality && (left || right)) {
      const a = left ?? literalValue(node.left);
      const b = right ?? literalValue(node.right);
      if (!a || !b) return false;
      const strict = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
      if (!strict && typeof a.value !== typeof b.value) return false; // leave loose coercion alone
      const equal = a.value === b.value;
      const negated = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      replace(node, constants.marker(negated ? !equal : equal));
      return true;
    }
    return false;
  };

  visit(sourceFile);
  return edits;
}

/**
 * Replace an `if` whose condition is constant with the branch that runs.
 * A block is unwrapped into the surrounding statements unless that could
 * change what a name refers to. When the branch always returns or throws,
 * the statements after it are unreachable and go too.
 */
function spliceIf(sourceFile: ts.SourceFile, node: ts.IfStatement, chosen: ts.Statement | undefined): TextEdit {
  const text = sourceFile.text;
  const parent = node.parent;
  const statements = statementList(parent);

  // `else if (false) {...}` with nothing after: drop the whole else clause.
  if (!chosen && ts.isIfStatement(parent) && parent.elseStatement === node) {
    return { start: parent.thenStatement.end, end: node.end, text: '' };
  }
  if (!chosen || (ts.isBlock(chosen) && chosen.statements.length === 0)) {
    return statements ? { ...statementRange(sourceFile, node), text: '' } : { start: node.getStart(sourceFile), end: node.end, text: '{}' };
  }
  // When the branch always returns or throws, what follows the `if` in the
  // same block can never run.
  const lastOfBranch = ts.isBlock(chosen) ? chosen.statements[chosen.statements.length - 1]! : chosen;
  const index = statements ? statements.indexOf(node) : -1;
  const following = statements ? statements.slice(index + 1) : [];
  const trimFollowing = following.length > 0 && isTerminal(lastOfBranch) && !following.some(isHoisted);
  const end = trimFollowing ? following[following.length - 1]!.end : node.end;

  // Only the statements that survive can clash with names the block declares.
  const surviving = statements ? [...statements.slice(0, index), ...(trimFollowing ? [] : following)] : [];
  if (!ts.isBlock(chosen) || !statements || declaresConflictingNames(chosen, surviving)) {
    return { start: node.getStart(sourceFile), end, text: chosen.getText(sourceFile) };
  }

  const first = chosen.statements[0]!;
  const ifIndent = indentationAt(text, node.getStart(sourceFile));
  const innerIndent = indentationAt(text, first.getStart(sourceFile));
  const extra = innerIndent.startsWith(ifIndent) ? innerIndent.slice(ifIndent.length) : '';

  // Keep comments that sit inside the block before its first statement.
  let body = text.slice(first.getFullStart(), lastOfBranch.end).replace(/^\s*\n/, '').trimStart();
  if (extra && !spansMultilineTemplate(chosen)) {
    body = body.split('\n').map((line, i) => (i > 0 && line.startsWith(innerIndent) ? ifIndent + line.slice(innerIndent.length) : line)).join('\n');
  }
  return { start: node.getStart(sourceFile), end, text: body };
}

function statementList(node: ts.Node): readonly ts.Statement[] | undefined {
  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) return node.statements;
  return undefined;
}

function isTerminal(statement: ts.Statement): boolean {
  return ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || ts.isBreakStatement(statement) || ts.isContinueStatement(statement);
}

/** Statements whose names exist before they run; removing them could change behaviour. */
function isHoisted(statement: ts.Statement): boolean {
  if (ts.isFunctionDeclaration(statement)) return true;
  return ts.isVariableStatement(statement) && !(statement.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const));
}

/**
 * Unwrapping is unsafe when the block declares a name that the surrounding
 * statements also use: it would collide with a declaration there or change
 * which variable an identifier there refers to.
 */
function declaresConflictingNames(block: ts.Block, siblings: readonly ts.Statement[]): boolean {
  const declared = new Set<string>();
  for (const statement of block.statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) {
      for (const declaration of statement.declarationList.declarations) collectBindingNames(declaration.name, declared);
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
      declared.add(statement.name.text);
    }
  }
  if (declared.size === 0) return false;
  let conflict = false;
  const visit = (node: ts.Node) => {
    if (conflict) return;
    if (ts.isIdentifier(node) && declared.has(node.text) && isVariableReference(node)) conflict = true;
    ts.forEachChild(node, visit);
  };
  for (const sibling of siblings) visit(sibling);
  return conflict;
}

/**
 * Whether an identifier names a variable, as opposed to a property, JSX
 * attribute or member name that merely has the same spelling.
 */
function isVariableReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  if ((ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)
    || ts.isMethodSignature(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  return true;
}

function collectBindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) into.add(name.text);
  else for (const element of name.elements) if (!ts.isOmittedExpression(element)) collectBindingNames(element.name, into);
}

function spansMultilineTemplate(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (found) return;
    if ((ts.isTemplateExpression(child) || ts.isNoSubstitutionTemplateLiteral(child)) && child.getText().includes('\n')) found = true;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** Remove a JSX child expression, and its line when it was alone on it. */
function jsxChildRemoval(sourceFile: ts.SourceFile, node: ts.JsxExpression): TextEdit {
  return { ...statementRange(sourceFile, node), text: '' };
}

/** Where the result is only tested for truthiness. */
function inBooleanContext(node: ts.Expression): boolean {
  const parent = node.parent;
  if ((ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === node) return true;
  if (ts.isForStatement(parent) && parent.condition === node) return true;
  if (ts.isConditionalExpression(parent) && parent.condition === node) return true;
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isParenthesizedExpression(parent)) return inBooleanContext(parent);
  if (ts.isBinaryExpression(parent) && (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return inBooleanContext(parent);
  }
  return false;
}

/** No side effects: safe to drop. */
function isPure(node: ts.Expression): boolean {
  const inner = stripParens(node);
  if (ts.isIdentifier(inner) || ts.isLiteralExpression(inner) || inner.kind === ts.SyntaxKind.TrueKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword || inner.kind === ts.SyntaxKind.NullKeyword || inner.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(inner)) return isPure(inner.expression);
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) return isPure(inner.operand);
  return false;
}

function literalValue(node: ts.Expression): { value: FeatureStateValue } | undefined {
  const inner = stripParens(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return { value: inner.text };
  if (ts.isNumericLiteral(inner)) return { value: Number(inner.text) };
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(inner.operand)) return { value: -Number(inner.operand.text) };
  if (inner.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
  if (inner.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
  if (inner.kind === ts.SyntaxKind.NullKeyword) return { value: null };
  return undefined;
}

function stripParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** Whether a conditional's branch needs parentheses when it replaces the conditional. */
function needsParens(branch: ts.Expression, conditional: ts.ConditionalExpression): boolean {
  const lowPrecedence = ts.isArrowFunction(branch) || ts.isYieldExpression(branch)
    || (ts.isBinaryExpression(branch) && (branch.operatorToken.kind === ts.SyntaxKind.CommaToken
      || (branch.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && branch.operatorToken.kind <= ts.SyntaxKind.LastAssignment)));
  if (!lowPrecedence) return false;
  const parent = conditional.parent;
  const acceptsAssignment = ts.isVariableDeclaration(parent) || ts.isReturnStatement(parent) || ts.isParenthesizedExpression(parent)
    || ts.isJsxExpression(parent) || ts.isPropertyAssignment(parent) || ts.isCallExpression(parent) || ts.isExpressionStatement(parent)
    || ts.isArrowFunction(parent);
  return !acceptsAssignment;
}
