"""Remove a Flagsmith flag from Python code, keeping what every user gets.

Reads a JSON request on stdin:
    {"root": str, "files": [str], "methods": [...], "flag": str,
     "state": {"enabled": bool, "value": str | int | bool | None}}
Writes {"changes": [{file, before, after, removed}], "refusals": [...], "notes": [...]}.

Three phases, like the TypeScript codemod:
1. Each read of the flag becomes a marker identifier (`__flagsweep_3__`)
   standing for its value. A variable holding the read is inlined.
2. Expressions involving a marker are folded until nothing changes:
   `not`, `and`/`or` (keeping Python's value semantics), `==`/`is`,
   conditional expressions, and `if`/`elif`/`else`, whose surviving branch is
   re-indented in place. A block left empty gets `pass`. Only code a marker
   touched is simplified, so a developer's own `if True:` stays.
3. Imports and constants the rewrite left unused are removed.

Every rewritten file must parse and must no longer read the flag, or the
whole rewrite is abandoned.

Positions: `ast` gives UTF-8 byte columns; they are converted to character
offsets before any slicing, or a single "é" earlier on a line would shift
every edit after it.
"""

import ast
import json
import os
import re
import sys

# Our own directory only (the scanned repository is never put on sys.path).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from py_scanner import Module, ModuleIndex, Resolver, candidate_modules, detect_wrappers, find_reads, method_table, with_wrappers  # noqa: E402

MARKER = re.compile(r"__flagsweep_(\d+)__")
FLAG_PROPERTIES = ("enabled", "value")
TERMINAL = (ast.Return, ast.Raise, ast.Continue, ast.Break)
BODY_FIELDS = ("body", "orelse", "finalbody")


class Refused(Exception):
    pass


# ---------------------------------------------------------------- positions --

class Source:
    def __init__(self, text):
        self.text = text
        # Generated text (imports, `pass`, lifted lines) must match the file.
        self.newline = "\r\n" if "\r\n" in text else "\n"
        self.lines = text.splitlines(keepends=True)
        self.starts = []
        offset = 0
        for line in self.lines:
            self.starts.append(offset)
            offset += len(line)
        self.starts.append(offset)

    def offset(self, lineno, col_bytes):
        if lineno - 1 >= len(self.lines):
            return len(self.text)
        line = self.lines[lineno - 1]
        chars = len(line.encode("utf-8")[:col_bytes].decode("utf-8", errors="ignore"))
        return self.starts[lineno - 1] + chars

    def span(self, node):
        return self.offset(node.lineno, node.col_offset), self.offset(node.end_lineno, node.end_col_offset)

    def segment(self, node):
        start, end = self.span(node)
        return self.text[start:end]

    def line_start(self, lineno):
        return self.starts[lineno - 1]

    def line_end(self, lineno):
        """Offset just after the line's newline."""
        return self.starts[lineno] if lineno < len(self.starts) else len(self.text)

    def indent(self, lineno):
        line = self.lines[lineno - 1] if lineno - 1 < len(self.lines) else ""
        return line[: len(line) - len(line.lstrip(" \t"))]


def apply_edits(text, edits):
    edits = sorted(edits, key=lambda e: (e[0], e[1]))
    for previous, current in zip(edits, edits[1:]):
        if current[0] < previous[1]:
            raise RuntimeError(f"overlapping edits {previous[:2]} and {current[:2]}")
    for start, end, replacement in reversed(edits):
        text = text[:start] + replacement + text[end:]
    return text


def outermost(edits):
    kept = []
    for edit in sorted(edits, key=lambda e: (e[0], -e[1])):
        if kept and edit[0] < kept[-1][1]:
            continue
        kept.append(edit)
    return kept


# ---------------------------------------------------------------- constants --

class Constants:
    def __init__(self, quote):
        self.values = []
        self.quote = quote

    def marker(self, value):
        self.values.append(value)
        return f"__flagsweep_{len(self.values) - 1}__"

    def lookup(self, node):
        while isinstance(node, ast.Expr):
            node = node.value
        if isinstance(node, ast.Name):
            match = MARKER.fullmatch(node.id)
            if match and int(match.group(1)) < len(self.values):
                return (self.values[int(match.group(1))],)
        return None

    def literal(self, value):
        if value is None or isinstance(value, bool):
            return repr(value)
        if isinstance(value, (int, float)):
            return repr(value)
        # JSON objects from get_object_value: rendered element by element, so
        # their strings use the file's quotes too.
        if isinstance(value, dict):
            return "{" + ", ".join(f"{self.literal(k)}: {self.literal(v)}" for k, v in value.items()) + "}"
        if isinstance(value, list):
            return "[" + ", ".join(self.literal(v) for v in value) + "]"
        text = repr(str(value))
        # repr picks its own quotes; match the file's style when that's free.
        if self.quote == '"' and text.startswith("'") and '"' not in value:
            text = '"' + text[1:-1].replace("\\'", "'") + '"'
        return text

    def finalise(self, text):
        return MARKER.sub(lambda m: self.literal(self.values[int(m.group(1))]), text)


def preferred_quote(text):
    single = len(re.findall(r"(?<![\"'])'[^'\n]*'", text))
    double = len(re.findall(r'(?<![\'"])"[^"\n]*"', text))
    return '"' if double > single else "'"


def literal_value(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (str, int, float, bool, type(None))):
        return (node.value,)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant) and isinstance(node.operand.value, (int, float)):
        return (-node.operand.value,)
    return None


# ------------------------------------------------------------ tree helpers --

def parents_of(tree):
    parents = {}
    for outer in ast.walk(tree):
        for child in ast.iter_child_nodes(outer):
            parents[child] = outer
    return parents


def body_containing(parents, stmt):
    """(owner node, field name, list) of the statement list holding `stmt`."""
    owner = parents.get(stmt)
    if owner is None:
        return None
    for field in BODY_FIELDS:
        block = getattr(owner, field, None)
        if isinstance(block, list) and stmt in block:
            return owner, field, block
    if isinstance(owner, (ast.Try,)) or hasattr(owner, "handlers"):
        for handler in getattr(owner, "handlers", []):
            if stmt in handler.body:
                return handler, "body", handler.body
    return None


def statement_removal(source, parents, stmt, removed_together=()):
    """Edit removing a statement. Removes its lines when it's alone on them; a
    block left empty gets `pass` instead, since Python needs one statement."""
    holder = body_containing(parents, stmt)
    if holder is not None:
        _, _, block = holder
        remaining = [s for s in block if s is not stmt and s not in removed_together]
        if not remaining and not isinstance(holder[0], ast.Module):
            start, end = source.span(stmt)
            return (start, end, "pass")
    first, last = stmt.lineno, stmt.end_lineno
    start, end = source.line_start(first), source.line_end(last)
    before = source.text[start:source.offset(first, stmt.col_offset)]
    after = source.text[source.offset(last, stmt.end_col_offset):end]
    if before.strip() or after.strip():
        span_start, span_end = source.span(stmt)
        return (span_start, span_end, "pass")
    if start == 0:
        # At the top of the file: blank lines after it would just lead the file.
        line = last
        while line < len(source.lines) and not source.lines[line].strip():
            line += 1
        return (0, source.line_end(line), "")
    # Blank lines above and below: take one, so no double gap is left.
    above_blank = first >= 2 and not source.lines[first - 2].strip()
    below_blank = last < len(source.lines) and not source.lines[last].strip()
    if above_blank and below_blank:
        end = source.line_end(last + 1)
    return (start, end, "")


def scope_of(parents, node):
    current = parents.get(node)
    while current is not None:
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Module)):
            return current
        current = parents.get(current)
    return None


# ----------------------------------------------------------------- phase 1 --

def replace_reads(module, source, reads, flag, state, constants):
    parents = parents_of(module.tree)
    edits, refusals, notes = [], [], []

    def refuse(node, reason):
        line = source.lines[node.lineno - 1].strip() if node.lineno - 1 < len(source.lines) else ""
        refusals.append({"line": node.lineno, "reason": reason, "snippet": line})

    def climb(node):
        while isinstance(parents.get(node), ast.Await):
            node = parents[node]
        return node

    def inlinable(assign, name):
        """A local assigned once, directly in its function's body, never
        rebound, and only read after it: its uses can take its value."""
        scope = scope_of(parents, assign)
        if scope is None or isinstance(scope, ast.Module) or assign not in scope.body:
            return None
        uses = []
        for node in ast.walk(scope):
            if isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
                return None
            if isinstance(node, ast.Name) and node.id == name:
                if isinstance(node.ctx, ast.Load):
                    uses.append(node)
                elif node is not assign_target(assign):
                    return None
        if any((u.lineno, u.col_offset) < (assign.end_lineno, assign.end_col_offset) for u in uses):
            return None
        return uses

    def replace_constant(expression, value):
        outer = climb(expression)
        parent = parents.get(outer)
        target = assign_target(parent) if isinstance(parent, (ast.Assign, ast.AnnAssign)) and parent.value is outer else None
        if target is not None:
            uses = inlinable(parent, target.id)
            if uses is not None:
                for use in uses:
                    start, end = source.span(use)
                    edits.append((start, end, constants.marker(value)))
                edits.append(statement_removal(source, parents, parent))
                return
        start, end = source.span(outer)
        edits.append((start, end, constants.marker(value)))

    def property_of(node):
        parent = parents.get(node)
        if isinstance(parent, ast.Attribute) and parent.value is node and parent.attr in FLAG_PROPERTIES and isinstance(parent.ctx, ast.Load):
            return parent, parent.attr
        return None

    def handle_flag_object(call):
        outer = climb(call)
        direct = property_of(outer)
        if direct:
            replace_constant(direct[0], state["enabled"] if direct[1] == "enabled" else state["value"])
            return
        parent = parents.get(outer)
        target = assign_target(parent) if isinstance(parent, (ast.Assign, ast.AnnAssign)) and parent.value is outer else None
        if target is None:
            refuse(call, "the flag object is used in a way flagsweep can't rewrite")
            return
        uses = inlinable(parent, target.id)
        if uses is None:
            refuse(call, "the flag object is stored in a variable that is reassigned, global, or used before it is set")
            return
        planned = []
        for use in uses:
            prop = property_of(use)
            if prop is None:
                refuse(use, f"the flag object `{target.id}` is used as a whole, not just .enabled or .value")
                return
            planned.append(prop)
        for access, name in planned:
            replace_constant(access, state["enabled"] if name == "enabled" else state["value"])
        edits.append(statement_removal(source, parents, parent))

    for read in reads:
        if not read.names or flag not in read.names:
            continue
        if len(read.names) > 1:
            refuse(read.call, f"the flag name could be any of {', '.join(read.names)}; rewrite it by hand")
            continue
        kind = read.method["read"]
        if kind == "enabled":
            replace_constant(read.call, state["enabled"])
        elif kind == "value":
            replace_constant(read.call, state["value"])
        elif kind == "flag":
            handle_flag_object(read.call)
        elif kind == "value_or_default":
            outcome = openfeature_outcome(state, read.method.get("valueType"))
            if outcome is not None:
                replace_constant(read.call, outcome[0])
                continue
            # Disabled, or the value isn't the requested type: OpenFeature
            # returns the caller's default, so that is what stays.
            default = default_argument(read.call, read.method.get("defaultIndex", 1))
            if default is None:
                refuse(read.call, "OpenFeature read without a default argument")
                continue
            literal = literal_value(default)
            if literal is not None:
                replace_constant(read.call, literal[0])
            else:
                start, end = source.span(climb(read.call))
                text = source.segment(default)
                simple = isinstance(default, (ast.Name, ast.Attribute, ast.Call, ast.Subscript, ast.Dict, ast.List))
                edits.append((start, end, text if simple else f"({text})"))
        elif kind == "exposure":
            outer = climb(read.call)
            statement = parents.get(outer)
            if isinstance(statement, ast.Expr):
                edits.append(statement_removal(source, parents, statement))
            else:
                refuse(read.call, "exposure tracking is used as a value")
        else:
            refuse(read.call, f"unsupported read kind {kind}")
    return edits, refusals, notes


def openfeature_outcome(state, value_type):
    """What Flagsmith's OpenFeature provider resolves a typed read to, or None
    when OpenFeature falls back to the caller's default. Mirrors
    openfeature_flagsmith/provider.py `_resolve` with its default options:
    disabled flags raise; the value must be an instance of the requested
    type (so an int flag read as float falls back, and a bool counts as an
    int, as `isinstance` says); object reads parse a JSON string."""
    if not state["enabled"]:
        return None
    value = state["value"]
    if value_type == "string":
        return (value,) if isinstance(value, str) else None
    if value_type == "integer":
        return (value,) if isinstance(value, int) else None
    if value_type == "float":
        return (value,) if isinstance(value, float) else None
    if value_type == "object":
        if not isinstance(value, str):
            return None
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError:
            return None
        return (parsed,) if isinstance(parsed, (dict, list)) else None
    return None


def default_argument(call, index):
    if index < len(call.args):
        return call.args[index]
    for keyword in call.keywords:
        if keyword.arg == "default_value":
            return keyword.value
    return None


def assign_target(statement):
    if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(statement.targets[0], ast.Name):
        return statement.targets[0]
    if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name) and statement.value is not None and statement.simple:
        return statement.target
    return None


# ----------------------------------------------------------------- phase 2 --

def simplify(text, constants):
    for _ in range(100):
        tree = ast.parse(text)
        source = Source(text)
        edits = collect(tree, source, constants)
        if not edits:
            return text
        text = apply_edits(text, outermost(edits))
    raise RuntimeError("simplification did not settle")


def collect(tree, source, constants):
    parents = parents_of(tree)
    edits = []
    known = constants.lookup

    def replace(node, text):
        start, end = source.span(node)
        edits.append((start, end, text))

    def keep(node, part):
        text = source.segment(part)
        if isinstance(part, (ast.NamedExpr, ast.Lambda, ast.Yield, ast.YieldFrom, ast.IfExp)):
            text = f"({text})"
            replace(node, text)
            return
        start, end = source.span(node)
        # `("new" if flag else "old")` → `"new"`, not `("new")`: grouping
        # parentheses around a single atom go, but never a call's own.
        atom = isinstance(part, (ast.Constant, ast.Name, ast.Attribute, ast.Call, ast.Subscript, ast.List, ast.Dict, ast.Set))
        before = source.text[:start].rstrip(" \t")
        after = source.text[end:].lstrip(" \t")
        parent = parents.get(node)
        calls_parens = isinstance(parent, ast.Call) and node in parent.args and len(parent.args) + len(parent.keywords) == 1
        if atom and before.endswith("(") and after.startswith(")") and not calls_parens and not isinstance(parent, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            open_at = len(before) - 1
            close_at = end + (len(source.text[end:]) - len(after))
            edits.append((open_at, close_at + 1, text))
            return
        replace(node, text)

    def in_boolean_context(node):
        parent = parents.get(node)
        if isinstance(parent, (ast.If, ast.While, ast.IfExp, ast.Assert)) and parent.test is node:
            return True
        if isinstance(parent, ast.UnaryOp) and isinstance(parent.op, ast.Not):
            return True
        if isinstance(parent, ast.comprehension) and node in parent.ifs:
            return True
        if isinstance(parent, ast.BoolOp):
            return in_boolean_context(parent)
        return False

    def fold_boolop(node):
        """`and`/`or` return an operand, not a bool, so only provably
        equivalent rewrites are made:
          a and True and b → a and b      a and False and b → a and False
          a or False or b  → a or b       a or True or b    → a or True
        A trailing constant identity (`a and True`) is dropped only where just
        truthiness matters."""
        is_and = isinstance(node.op, ast.And)
        values = node.values
        kept, changed = [], False
        for index, value in enumerate(values):
            k = known(value)
            last = index == len(values) - 1
            if k is None:
                kept.append(value)
                continue
            identity = bool(k[0]) if is_and else not bool(k[0])
            if identity and not last:
                changed = True  # drops out: evaluation just continues
                continue
            kept.append(value)
            if not identity and not last:
                changed = True  # short-circuits here: the rest never runs
                break
        if len(kept) > 1 and in_boolean_context(node):
            k = known(kept[-1])
            if k is not None and (bool(k[0]) if is_and else not bool(k[0])):
                kept.pop()
                changed = True
        if not changed:
            return False
        if len(kept) == 1:
            keep(node, kept[0])
        else:
            joiner = " and " if is_and else " or "
            parts = []
            for value in kept:
                text = source.segment(value)
                # Operands keep their own grouping: a nested `or` inside `and` needs it.
                if isinstance(value, (ast.BoolOp, ast.IfExp, ast.Lambda, ast.NamedExpr)):
                    text = f"({text})"
                parts.append(text)
            replace(node, joiner.join(parts))
        return True

    def fold_compare(node):
        if len(node.ops) != 1:
            return False
        left, right = node.left, node.comparators[0]
        a = known(left) or (literal_value(left) if known(right) else None)
        b = known(right) or (literal_value(right) if known(left) else None)
        if a is None or b is None:
            return False
        op = node.ops[0]
        if isinstance(op, (ast.Eq, ast.NotEq)):
            # Both sides are plain str/int/float/bool/None values, so Python's own
            # == is exactly what the program would compute (including 1 == True).
            equal = a[0] == b[0]
            result = equal if isinstance(op, ast.Eq) else not equal
        elif isinstance(op, (ast.Is, ast.IsNot)):
            singletons = (None, True, False)
            if not (any(a[0] is s for s in singletons) or any(b[0] is s for s in singletons)):
                return False
            same = a[0] is b[0]
            result = same if isinstance(op, ast.Is) else not same
        else:
            return False
        replace(node, constants.marker(result))
        return True

    def visit(node):
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            k = known(node.operand)
            if k is not None:
                replace(node, constants.marker(not k[0]))
                return
        if isinstance(node, ast.BoolOp) and fold_boolop(node):
            return
        if isinstance(node, ast.Compare) and fold_compare(node):
            return
        if isinstance(node, ast.IfExp):
            k = known(node.test)
            if k is not None:
                keep(node, node.body if k[0] else node.orelse)
                return
        if isinstance(node, ast.Expr) and known(node.value) is not None:
            edits.append(statement_removal(source, parents, node))
            return
        if isinstance(node, ast.If):
            k = known(node.test)
            if k is not None:
                edits.append(splice_if(source, parents, node, bool(k[0])))
                return
        for child in ast.iter_child_nodes(node):
            visit(child)

    visit(tree)
    return edits


def splice_if(source, parents, node, truthy):
    """Replace an `if` whose test is constant with the branch that runs."""
    holder = body_containing(parents, node)
    chosen = node.body if truthy else node.orelse

    # `if False: ... elif c: ...` → `if c: ...`: drop up to the "el" of "elif".
    if not truthy and len(chosen) == 1 and isinstance(chosen[0], ast.If):
        elif_start = source.offset(chosen[0].lineno, chosen[0].col_offset)
        if source.text.startswith("elif", elif_start):
            return (source.offset(node.lineno, node.col_offset), elif_start + 2, "")

    if not chosen:
        return statement_removal(source, parents, node)

    if_start = source.offset(node.lineno, node.col_offset)
    if_line_start = source.line_start(node.lineno)
    whole_lines = not source.text[if_line_start:if_start].strip()
    end = source.line_end(node.end_lineno) if whole_lines else source.offset(node.end_lineno, node.end_col_offset)

    # Code after a branch that always returns or raises can never run.
    if holder is not None and isinstance(chosen[-1], TERMINAL) and not isinstance(holder[0], ast.Module):
        block = holder[2]
        following = block[block.index(node) + 1:]
        if following:
            end = source.line_end(following[-1].end_lineno)

    first = chosen[0]
    header_on_line = source.text[source.line_start(first.lineno):source.offset(first.lineno, first.col_offset)].strip()
    if header_on_line or not whole_lines:
        # A suite on its header's line (`if x: return y`, `else: z`): take the
        # statements' own text, not the line, so the header doesn't come along.
        text = "; ".join(source.segment(s) for s in chosen)
        if whole_lines:
            return (if_line_start, end, source.indent(node.lineno) + text + source.newline)
        return (if_start, source.offset(node.end_lineno, node.end_col_offset), text)

    # Lift the branch's lines, with comments just above its first statement.
    start_line = first.lineno
    if_indent = source.indent(node.lineno)
    body_indent = source.indent(first.lineno)
    while start_line > node.lineno + 1:
        previous = source.lines[start_line - 2]
        if previous.strip().startswith("#") and len(source.indent(start_line - 1)) > len(if_indent):
            start_line -= 1
        else:
            break
    lifted = source.text[source.line_start(start_line):source.line_end(chosen[-1].end_lineno)]
    shift = len(body_indent) - len(if_indent)
    if shift > 0:
        protected = string_lines(chosen)
        out = []
        for offset, line in enumerate(lifted.splitlines(keepends=True)):
            lineno = start_line + offset
            if lineno in protected:
                out.append(line)
                continue
            leading = len(line) - len(line.lstrip(" \t"))
            out.append(line[min(shift, leading):] if line.strip() else line)
        lifted = "".join(out)
    if not lifted.endswith("\n"):
        lifted += source.newline
    return (if_line_start, end, lifted)


def string_lines(statements):
    """Lines inside multi-line strings: re-indenting them would change the string."""
    protected = set()
    for statement in statements:
        for node in ast.walk(statement):
            if isinstance(node, (ast.Constant, ast.JoinedStr)) and node.end_lineno > node.lineno:
                if isinstance(node, ast.JoinedStr) or isinstance(node.value, (str, bytes)):
                    protected.update(range(node.lineno + 1, node.end_lineno + 1))
    return protected


# ----------------------------------------------------------------- phase 3 --

def name_uses(tree):
    """How often each name is read, plus names exported through __all__."""
    counts = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Load, ast.Del)):
            counts[node.id] = counts.get(node.id, 0) + 1
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__all__" for t in node.targets):
            for element in ast.walk(node.value):
                if isinstance(element, ast.Constant) and isinstance(element.value, str):
                    counts[element.value] = counts.get(element.value, 0) + 1
    return counts


def remove_newly_unused(before, after, rel, other_modules, resolver):
    """Drop imports and module constants used before the rewrite and unused after."""
    if os.path.basename(rel) == "__init__.py":
        return after, []  # its imports are the package's public names
    old, new = name_uses(ast.parse(before)), name_uses(ast.parse(after))
    tree = ast.parse(after)
    source = Source(after)
    parents = parents_of(tree)

    def orphaned(name):
        return old.get(name, 0) > 0 and new.get(name, 0) == 0

    edits, removed = [], []
    gone_statements = []
    for statement in tree.body:
        if isinstance(statement, ast.ImportFrom) and statement.module != "__future__":
            keep_aliases = [a for a in statement.names if a.name == "*" or not orphaned(a.asname or a.name)]
            if len(keep_aliases) == len(statement.names):
                continue
            removed += [f"import {a.asname or a.name}" for a in statement.names if a not in keep_aliases]
            if not keep_aliases:
                gone_statements.append(statement)
                continue
            start, end = source.span(statement)
            edits.append((start, end, render_import_from(statement, keep_aliases, source.segment(statement), source.newline)))
        elif isinstance(statement, ast.Import):
            keep_aliases = [a for a in statement.names if not orphaned(a.asname or a.name.split(".")[0])]
            if len(keep_aliases) == len(statement.names):
                continue
            removed += [f"import {a.asname or a.name}" for a in statement.names if a not in keep_aliases]
            if not keep_aliases:
                gone_statements.append(statement)
                continue
            start, end = source.span(statement)
            edits.append((start, end, "import " + ", ".join(alias_text(a) for a in keep_aliases)))
        else:
            target = assign_target(statement)
            # A literal assignment (a flag name, or a value only the dead branch
            # used, like SHIPPING = 4.99) has no side effects, so it can go.
            if target is None or not isinstance(statement.value, ast.Constant) or isinstance(statement.value.value, bytes):
                continue
            if orphaned(target.id) and not imported_elsewhere(rel, target.id, other_modules, resolver):
                removed.append(f"constant {target.id}")
                gone_statements.append(statement)
    for statement in gone_statements:
        edits.append(statement_removal(source, parents, statement, removed_together=gone_statements))
    return (apply_edits(after, edits) if edits else after), removed


def imported_elsewhere(rel, name, modules, resolver):
    # Only files mentioning the name can import it.
    others = modules.containing([name]) if isinstance(modules, ModuleIndex) else list(modules.values())
    for module in others:
        if module.rel_path == rel:
            continue
        # `import pricing; pricing.SHIPPING`: the module isn't known without
        # types, so any attribute with this name keeps it.
        if any(isinstance(node, ast.Attribute) and node.attr == name for node in ast.walk(module.tree)):
            return True
        for local, (level, source_module, original) in module.imports.items():
            if original != name:
                continue
            target = resolver.find_module(module, level, source_module)
            if target is not None and target.rel_path == rel:
                return True
    return False


def alias_text(alias):
    return f"{alias.name} as {alias.asname}" if alias.asname else alias.name


def render_import_from(statement, aliases, original_text, newline="\n"):
    module = "." * statement.level + (statement.module or "")
    names = [alias_text(a) for a in aliases]
    if "(" in original_text and "\n" in original_text:
        body = "".join(f"    {n},{newline}" for n in names)
        return f"from {module} import ({newline}{body})"
    return f"from {module} import {', '.join(names)}"


# -------------------------------------------------------------------- main --

def main():
    request = json.load(sys.stdin)
    root, files, flag, state = request["root"], request["files"], request["flag"], request["state"]
    modules = ModuleIndex(root, files)
    resolver = Resolver(modules)
    base = method_table(request["methods"])
    methods = with_wrappers(base, detect_wrappers(modules, resolver, base))
    out = {"changes": [], "refusals": [], "notes": []}

    for module in candidate_modules(modules, methods):
        rel = module.rel_path
        reads = [r for r in find_reads(module, resolver, methods) if r.names and flag in r.names]
        if not reads:
            continue
        with open(os.path.join(root, rel), encoding="utf-8", newline="") as handle:
            before = handle.read()
        source = Source(before)
        constants = Constants(preferred_quote(before))
        edits, refusals, notes = replace_reads(module, source, reads, flag, state, constants)
        out["refusals"] += [{**r, "file": rel} for r in refusals]
        out["notes"] += [{"file": rel, "message": n} for n in notes]
        if not edits:
            continue
        try:
            rewritten = apply_edits(before, outermost(edits))
            simplified = constants.finalise(simplify(rewritten, constants))
            after, removed = remove_newly_unused(before, simplified, rel, modules, resolver)
            verify(rel, after, flag, len(refusals), modules, resolver, methods)
        except (SyntaxError, RuntimeError, Refused) as error:
            out["refusals"].append({"file": rel, "line": reads[0].call.lineno, "snippet": "", "reason": f"rewrite abandoned, nothing changed: {error}"})
            continue
        if after != before:
            out["changes"].append({"file": rel, "before": before, "after": after, "removed": removed})

    out["notes"] += [{"file": e["file"], "message": e["message"]} for e in modules.errors]
    json.dump(out, sys.stdout)


def verify(rel, after, flag, refused, modules, resolver, methods):
    if MARKER.search(after):
        raise Refused("a codemod marker was left in the code")
    try:
        tree = ast.parse(after)
    except SyntaxError as error:
        raise Refused(f"the result would not parse ({error.msg}, line {error.lineno})") from error
    rewritten = Module(rel, tree, after.splitlines())
    previous = modules.get(rel)
    modules[rel] = rewritten
    try:
        resolver_after = Resolver(modules)
        remaining = [r for r in find_reads(rewritten, resolver_after, methods) if r.names == [flag]]
    finally:
        modules[rel] = previous
    if len(remaining) > refused:
        raise Refused(f"{len(remaining) - refused} read(s) of {flag} would remain")


if __name__ == "__main__":
    main()
