"""Find Flagsmith flag reads in Python files with the standard `ast` module.

Reads a JSON request on stdin:
    {"root": str, "files": [str], "methods": [{"name", "read", "argIndex", "generic"}]}
Writes {"references": [...], "dynamic": [...], "errors": [...]} on stdout.

A flag name is resolved when it is a string literal, a module-level string
constant, a class attribute holding a string (including `str` Enums), or one
of those imported with `from module import NAME` from another scanned file.
A conditional expression over resolvable names yields a "union".
"""

import ast
import json
import os
import re
import sys

FLAG_RECEIVER = re.compile(r"flag", re.IGNORECASE)
OPENFEATURE_MODULES = ("openfeature", "openfeature_flagsmith")
OPENFEATURE_RECEIVER = re.compile(r"openfeature|flag|feature", re.IGNORECASE)


class Module:
    def __init__(self, rel_path, tree, source_lines):
        self.rel_path = rel_path
        self.tree = tree
        self.lines = source_lines
        self.constants = {}  # NAME -> str
        self.classes = {}  # ClassName -> {ATTR: str}
        self.imports = {}  # local name -> (level, module dotted path, original name)
        self.module_aliases = {}  # local name -> dotted module, from `import a.b as c`
        self.imports_flagsmith = False
        self.imports_openfeature = False
        self._collect()
        self._parents = None
        self._calls = None

    def calls(self):
        """Every call in the module, collected in one walk and kept."""
        if self._calls is None:
            self._calls = [node for node in ast.walk(self.tree) if isinstance(node, ast.Call)]
        return self._calls

    def parent(self, node):
        if self._parents is None:
            self._parents = {}
            for outer in ast.walk(self.tree):
                for child in ast.iter_child_nodes(outer):
                    self._parents[child] = outer
        return self._parents.get(node)

    def _collect(self):
        for node in self.tree.body:
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                for name, value in _assignments(node):
                    if isinstance(value, ast.Constant) and isinstance(value.value, str):
                        self.constants[name] = value.value
            elif isinstance(node, ast.ClassDef):
                attrs = {}
                for item in node.body:
                    if isinstance(item, (ast.Assign, ast.AnnAssign)):
                        for name, value in _assignments(item):
                            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                                attrs[name] = value.value
                self.classes[node.name] = attrs
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.split(".")[0] == "flagsmith":
                        self.imports_flagsmith = True
                    if alias.name.split(".")[0] in OPENFEATURE_MODULES:
                        self.imports_openfeature = True
                    if alias.asname:
                        self.module_aliases[alias.asname] = alias.name
                    elif "." not in alias.name:
                        self.module_aliases[alias.name] = alias.name
            elif isinstance(node, ast.ImportFrom):
                if node.module is not None and node.module.split(".")[0] == "flagsmith":
                    self.imports_flagsmith = True
                if node.module is not None and node.module.split(".")[0] in OPENFEATURE_MODULES:
                    self.imports_openfeature = True
                for alias in node.names:
                    # `from . import helpers` has no module: the name is a module itself.
                    self.imports[alias.asname or alias.name] = (node.level, node.module, alias.name)


def _assignments(node):
    if isinstance(node, ast.Assign):
        for target in node.targets:
            if isinstance(target, ast.Name):
                yield target.id, node.value
    elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
        yield node.target.id, node.value


class ModuleIndex:
    """Every Python file in the scan, parsed only when something needs it.

    Most files in a codebase can't contain a flag read, so parsing them all
    is wasted work (on Flagsmith's own 2,000-file backend, most of a minute).
    A file is parsed when its text contains a method name being looked for,
    or when an import that matters points at it.
    """

    def __init__(self, root, files):
        self.root = root
        self.files = list(files)
        self._texts = {}
        self._modules = {}
        self.errors = []

    def keys(self):
        return self.files

    def text(self, rel):
        if rel not in self._texts:
            try:
                with open(os.path.join(self.root, rel), encoding="utf-8") as handle:
                    self._texts[rel] = handle.read()
            except (OSError, UnicodeDecodeError) as error:
                self._texts[rel] = None
                self.errors.append({"file": rel, "message": str(error)})
        return self._texts[rel]

    def get(self, rel):
        if rel in self._modules:
            return self._modules[rel]
        module = None
        source = self.text(rel)
        if source is not None:
            try:
                module = Module(rel, ast.parse(source, filename=rel), source.splitlines())
            except SyntaxError as error:
                self.errors.append({"file": rel, "message": f"syntax error: {error.msg} (line {error.lineno})"})
            except ValueError as error:
                self.errors.append({"file": rel, "message": str(error)})
        self._modules[rel] = module
        return module

    def __setitem__(self, rel, module):
        self._modules[rel] = module

    def containing(self, words):
        """Parsed modules whose text contains any of `words`."""
        words = [w for w in set(words) if w]
        found = []
        for rel in self.files:
            text = self.text(rel)
            if text is not None and any(w in text for w in words):
                module = self.get(rel)
                if module is not None:
                    found.append(module)
        return found


class Resolver:
    def __init__(self, modules):
        # A ModuleIndex (parses on demand) or a plain {rel_path: Module}.
        self.modules = modules
        self.by_dotted = {}
        for rel in modules.keys():
            dotted = rel[:-3].replace("/", ".")
            if dotted.endswith(".__init__"):
                dotted = dotted[: -len(".__init__")]
            self.by_dotted[dotted] = rel
        self._absolute = {}

    def find_module(self, current, level, module_name):
        if level:
            base = current.rel_path.split("/")[:-1]
            if level > 1:
                base = base[: len(base) - (level - 1)]
            dotted = ".".join(base + ([module_name] if module_name else []))
            rel = self.by_dotted.get(dotted)
            return self.modules.get(rel) if rel else None
        # Absolute import: match a suffix so src-layouts resolve.
        if module_name not in self._absolute:
            self._absolute[module_name] = next(
                (rel for dotted, rel in self.by_dotted.items() if dotted == module_name or dotted.endswith("." + module_name)),
                None,
            )
        rel = self._absolute[module_name]
        return self.modules.get(rel) if rel else None

    def name(self, module, identifier, depth=0):
        if identifier in module.constants:
            return module.constants[identifier]
        if identifier in module.imports and depth < 5:
            level, source, original = module.imports[identifier]
            target = self.find_module(module, level, source)
            if target is not None:
                return self.name(target, original, depth + 1)
        return None

    def attribute(self, module, node, depth=0):
        # Flags.NEW_CHECKOUT or Flags.NEW_CHECKOUT.value
        if isinstance(node, ast.Attribute) and node.attr == "value":
            inner = self.attribute(module, node.value, depth)
            if inner is not None:
                return inner
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            owner, attr = node.value.id, node.attr
            if owner in module.classes:
                return module.classes[owner].get(attr)
            if owner in module.imports and depth < 5:
                level, source, original = module.imports[owner]
                # `from . import flag_names` → flag_names.NEW_CHECKOUT: the owner is a module.
                submodule = self.find_module(module, level, f"{source}.{original}" if source else original)
                if submodule is not None:
                    return self.name(submodule, attr, depth + 1)
                target = self.find_module(module, level, source)
                if target is not None and original in target.classes:
                    return target.classes[original].get(attr)
            if owner in module.module_aliases and depth < 5:
                # `import app.flag_names as names` → names.NEW_CHECKOUT
                submodule = self.find_module(module, 0, module.module_aliases[owner])
                if submodule is not None:
                    return self.name(submodule, attr, depth + 1)
        return None

    def resolve(self, module, node):
        """Return (names, resolution) or None."""
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return [node.value], "literal"
        if isinstance(node, ast.Name):
            value = self.name(module, node.id)
            return ([value], "constant") if value is not None else None
        if isinstance(node, ast.Attribute):
            value = self.attribute(module, node)
            return ([value], "constant") if value is not None else None
        if isinstance(node, ast.IfExp):
            left, right = self.resolve(module, node.body), self.resolve(module, node.orelse)
            if left is None or right is None:
                return None
            names = sorted(set(left[0] + right[0]))
            return names, ("constant" if len(names) == 1 else "union")
        return None


def load_modules(root, files):
    """Parse every file now. Returns (modules by relative path, errors)."""
    index = ModuleIndex(root, files)
    modules = {rel: m for rel in files if (m := index.get(rel)) is not None}
    return modules, index.errors


class Read:
    """One SDK read of a flag: the call, the method, and the flag name(s) if known."""

    def __init__(self, call, method, arg, names, resolution):
        self.call, self.method, self.arg, self.names, self.resolution = call, method, arg, names, resolution


def find_reads(module, resolver, methods):
    """Every flag read in a module. Shared by the scanner and the codemod."""
    reads = []
    for node in module.calls():
        func = node.func
        if isinstance(func, ast.Attribute):
            name = func.attr
        elif isinstance(func, ast.Name):
            name = func.id
        else:
            continue
        candidates = methods.get(name)
        if not candidates:
            continue  # the common case: decided without rendering anything
        receiver = ast.unparse(func.value) if isinstance(func, ast.Attribute) else None
        method = _match(module, resolver, candidates, node, receiver)
        if method is None:
            continue
        arg = _argument(node, method["argIndex"])
        if arg is None:
            continue
        resolved = resolver.resolve(module, arg)
        names, resolution = resolved if resolved else (None, None)
        reads.append(Read(node, method, arg, names, resolution))
    return reads


def _match(module, resolver, candidates, call, receiver):
    for method in candidates:
        wrapper = method.get("wrapper")
        if wrapper is None:
            if method.get("openfeature"):
                # OpenFeature's method names are shared by every provider: count
                # them with evidence of OpenFeature itself.
                if module.imports_openfeature or (receiver and OPENFEATURE_RECEIVER.search(receiver)):
                    return method
                continue
            if method["generic"] and not module.imports_flagsmith and not (receiver and FLAG_RECEIVER.search(receiver)):
                continue
            return method
        if _calls_wrapper(module, resolver, call, wrapper):
            return method
    return None


def _calls_wrapper(module, resolver, call, wrapper):
    """Whether `call` calls the wrapper function, as far as imports can tell."""
    func = call.func
    defined_in = wrapper["module"]
    if wrapper["kind"] == "function":
        if isinstance(func, ast.Name):
            if module.rel_path == defined_in and func.id == wrapper["name"]:
                return True
            if func.id in module.imports:
                level, source, original = module.imports[func.id]
                target = resolver.find_module(module, level, source)
                return target is not None and target.rel_path == defined_in and original == wrapper["name"]
            return False
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            alias = func.value.id
            target = None
            if alias in module.module_aliases:
                target = resolver.find_module(module, 0, module.module_aliases[alias])
            elif alias in module.imports:  # from pkg import helpers; helpers.flag_on(...)
                level, source, original = module.imports[alias]
                target = resolver.find_module(module, level, f"{source}.{original}" if source else original)
            return target is not None and target.rel_path == defined_in
        return False
    # A method: the receiver's class can't be known without types. Accept
    # `self.name(...)` in its own module, and otherwise only names that say
    # "flag" or "feature", like the TypeScript scanner's fallback.
    if isinstance(func, ast.Attribute):
        if isinstance(func.value, ast.Name) and func.value.id in ("self", "cls") and module.rel_path == defined_in:
            return True
        return bool(re.search(r"flag|feature", wrapper["name"], re.IGNORECASE))
    return False


def detect_wrappers(modules, resolver, methods):
    """Functions that read a flag named by their own parameter, such as
    `def flag_on(name): return get_flags().is_feature_enabled(name)`.
    Calls to them count as reads. Repeats so wrappers of wrappers are found."""
    found = {}
    for _ in range(5):
        current = with_wrappers(methods, found.values())
        added = False
        for module in candidate_modules(modules, current):
            for read in find_reads(module, resolver, current):
                if read.names is not None or not isinstance(read.arg, ast.Name):
                    continue
                owner = enclosing_function(module, read.call)
                if owner is None:
                    continue
                fn, is_method = owner
                params = [a.arg for a in fn.args.posonlyargs + fn.args.args]
                if read.arg.id not in params or _rebinds(fn, read.arg.id):
                    continue
                skip_self = 1 if is_method and params and params[0] in ("self", "cls") else 0
                index = params.index(read.arg.id) - skip_self
                key = (module.rel_path, fn.lineno, fn.name)
                if key in found or index < 0:
                    continue
                found[key] = {
                    "name": fn.name, "read": read.method["read"], "argIndex": index, "generic": False,
                    "wraps": read.method["name"], "line": fn.lineno, "valueType": read.method.get("valueType"),
                    "wrapper": {"name": fn.name, "module": module.rel_path, "kind": "method" if is_method else "function"},
                }
                added = True
        if not added:
            break
    return list(found.values())


def candidate_modules(modules, methods):
    """Modules that could contain a read of one of `methods`: with a
    ModuleIndex, only files whose text mentions a method name get parsed."""
    if isinstance(modules, ModuleIndex):
        return modules.containing(methods.keys())
    return list(modules.values())


def with_wrappers(methods, wrappers):
    combined = {name: list(entries) for name, entries in methods.items()}
    for wrapper in wrappers:
        combined.setdefault(wrapper["name"], []).append(wrapper)
    return combined


def enclosing_function(module, node):
    current = module.parent(node)
    while current is not None:
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return current, isinstance(module.parent(current), ast.ClassDef)
        if isinstance(current, (ast.Lambda, ast.ClassDef)):
            return None
        current = module.parent(current)
    return None


def _rebinds(fn, name):
    """The parameter is assigned inside the function, so it may not hold the caller's value."""
    for node in ast.walk(fn):
        if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del)):
            return True
    return False


def forwards_wrapper_parameter(module, read, wrappers):
    owner = enclosing_function(module, read.call)
    if owner is None or not isinstance(read.arg, ast.Name):
        return False
    fn, _ = owner
    return any(w["wrapper"]["module"] == module.rel_path and w["line"] == fn.lineno and w["name"] == fn.name for w in wrappers)


def method_table(methods):
    table = {}
    for method in methods:
        table.setdefault(method["name"], []).append(method)
    return table


# ---- what the code does with a flag's value --------------------------------

_NO_LITERAL = object()


def literal_of(module, resolver, node):
    """The literal a node certainly is, or _NO_LITERAL."""
    if isinstance(node, ast.Constant) and (node.value is None or isinstance(node.value, (str, int, float, bool))):
        return node.value
    if (isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant)
            and isinstance(node.operand.value, (int, float)) and not isinstance(node.operand.value, bool)):
        return -node.operand.value
    if isinstance(node, ast.Name):
        value = resolver.name(module, node.id)
        return value if value is not None else _NO_LITERAL
    if isinstance(node, ast.Attribute):
        value = resolver.attribute(module, node)
        return value if value is not None else _NO_LITERAL
    return _NO_LITERAL


def _scope(module, node):
    current = module.parent(node)
    while current is not None and not isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.Module)):
        current = module.parent(current)
    return current if current is not None else module.tree


def _alias_uses(module, node):
    """`name = <node>`, assigned once in its scope: every load of `name` there."""
    parent = module.parent(node)
    target = None
    if isinstance(parent, ast.Assign) and parent.value is node and len(parent.targets) == 1 and isinstance(parent.targets[0], ast.Name):
        target = parent.targets[0].id
    elif isinstance(parent, ast.AnnAssign) and parent.value is node and isinstance(parent.target, ast.Name):
        target = parent.target.id
    if target is None:
        return []
    scope = _scope(module, node)
    stores, loads = 0, []
    for inner in ast.walk(scope):
        if isinstance(inner, ast.Name) and inner.id == target:
            if isinstance(inner.ctx, ast.Load):
                loads.append(inner)
            else:
                stores += 1
        elif isinstance(inner, (ast.Global, ast.Nonlocal)) and target in inner.names:
            return []
    return loads if stores == 1 else []


def _attribute(module, node, name):
    parent = module.parent(node)
    if isinstance(parent, ast.Attribute) and parent.value is node and parent.attr == name:
        return parent
    return None


def comparisons(module, resolver, read):
    """Literals the code compares the read's value with:
    `get_feature_value("plan") == "pro"`, `flag.value in ("a", "b")`,
    `match value: case "dark": ...`. Only certain ones: the other side must be
    a literal or a constant that resolves to one."""
    kind = read.method["read"]
    holders = []  # (node holding the value, subject)
    if kind in ("value", "value_or_default"):
        holders = [(n, None) for n in [read.call] + _alias_uses(module, read.call)]
    elif kind == "flag":
        for flag in [read.call] + _alias_uses(module, read.call):
            # .variant is the key of the variant the identity was bucketed into.
            for name, subject in (("value", None), ("variant", "variant")):
                access = _attribute(module, flag, name)
                if access is not None:
                    holders += [(n, subject) for n in [access] + _alias_uses(module, access)]
    out, seen = [], set()
    subject = None

    def add(value, semantics, at):
        key = (repr(value), type(value).__name__, semantics, at.lineno, subject)
        if key not in seen:
            seen.add(key)
            entry = {"value": value, "semantics": semantics, "line": at.lineno}
            if subject:
                entry["subject"] = subject
            out.append(entry)

    for holder, subject in holders:
        parent = module.parent(holder)
        if isinstance(parent, ast.Compare) and len(parent.ops) == 1:
            op, left, right = parent.ops[0], parent.left, parent.comparators[0]
            other = right if left is holder else left if right is holder else None
            if other is None:
                continue
            if isinstance(op, (ast.Eq, ast.NotEq)):
                value = literal_of(module, resolver, other)
                if value is not _NO_LITERAL:
                    add(value, "python", parent)
            elif isinstance(op, (ast.Is, ast.IsNot)):
                value = literal_of(module, resolver, other)
                if value is None or isinstance(value, bool):
                    add(value, "identity", parent)
            elif isinstance(op, (ast.In, ast.NotIn)) and left is holder and isinstance(right, (ast.Tuple, ast.List, ast.Set)):
                values = [literal_of(module, resolver, e) for e in right.elts]
                if values and all(v is not _NO_LITERAL for v in values):
                    for value in values:
                        add(value, "python", parent)
        elif isinstance(parent, ast.Match) and parent.subject is holder:
            for case in parent.cases:
                patterns = case.pattern.patterns if isinstance(case.pattern, ast.MatchOr) else [case.pattern]
                for pattern in patterns:
                    if isinstance(pattern, ast.MatchValue):
                        value = literal_of(module, resolver, pattern.value)
                        if value is not _NO_LITERAL:
                            add(value, "python", pattern)
                    elif isinstance(pattern, ast.MatchSingleton):
                        add(pattern.value, "identity", pattern)
    return sorted(out, key=lambda c: c["line"])


def fallback(module, resolver, read):
    """An OpenFeature read's default argument, when it's a literal."""
    index = read.method.get("defaultIndex")
    if index is None:
        return _NO_LITERAL
    if index < len(read.call.args):
        node = read.call.args[index]
    else:
        node = next((k.value for k in read.call.keywords if k.arg == "default_value"), None)
    return _NO_LITERAL if node is None else literal_of(module, resolver, node)


def main():
    request = json.load(sys.stdin)
    root, files = request["root"], request["files"]
    out = {"references": [], "dynamic": [], "wrappers": [], "errors": []}

    modules = ModuleIndex(root, files)
    resolver = Resolver(modules)
    base = method_table(request["methods"])
    wrappers = detect_wrappers(modules, resolver, base)
    methods = with_wrappers(base, wrappers)
    out["wrappers"] = [
        {"name": w["name"], "read": w["read"], "argIndex": w["argIndex"], "wraps": w["wraps"], "file": w["wrapper"]["module"], "line": w["line"],
         **({"valueType": w["valueType"]} if w.get("valueType") else {})}
        for w in wrappers
    ]

    for module in candidate_modules(modules, methods):
        rel = module.rel_path
        # The Python provider's FlagsmithExposureHook is attached at the call
        # site (FlagEvaluationOptions(hooks=[...])) or to a client: OpenFeature
        # reads in a file that uses it record experiment exposures.
        hooked = any("FlagsmithExposureHook" in line for line in module.lines)
        for read in find_reads(module, resolver, methods):
            node = read.call
            line = module.lines[node.lineno - 1].strip()[:240] if node.lineno - 1 < len(module.lines) else ""
            ref = {"file": rel, "line": node.lineno, "column": node.col_offset + 1, "language": "python", "method": read.method["name"], "snippet": line}
            if read.names is None:
                if forwards_wrapper_parameter(module, read, wrappers):
                    continue
                out["dynamic"].append({**ref, "expression": ast.unparse(read.arg)[:200]})
                continue
            extra = {}
            compared = comparisons(module, resolver, read)
            if compared:
                extra["compared"] = compared
            if read.method.get("openfeature"):
                extra["runtime"] = "python"
                if hooked:
                    extra["hooked"] = True
            if read.method.get("valueType"):
                extra["expects"] = read.method["valueType"]
                default = fallback(module, resolver, read)
                if default is not _NO_LITERAL:
                    extra["fallback"] = default
            for flag in read.names:
                out["references"].append({**ref, "flag": flag, "read": read.method["read"], "resolution": read.resolution, **extra})

    # Only files that could hold a read were parsed, so only their errors matter.
    out["errors"] = sorted(modules.errors, key=lambda e: e["file"])
    json.dump(out, sys.stdout)


def _argument(call, index):
    if index < len(call.args):
        return call.args[index]
    # The Flagsmith SDKs name the first parameter feature_name; OpenFeature, flag_key.
    for keyword in call.keywords:
        if keyword.arg in ("feature_name", "feature", "flag_key"):
            return keyword.value
    return None


if __name__ == "__main__":
    main()
