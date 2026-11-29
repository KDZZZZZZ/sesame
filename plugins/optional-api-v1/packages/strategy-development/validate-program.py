"""Compile frozen strategy sources and locate callbacks without importing author code."""
import ast
import importlib.metadata
import json
import re
import sys


def validate(bundle):
    definitions = {}
    imports = set()
    for path, text in bundle["files"].items():
        tree = ast.parse(text, filename=path)
        compile(tree, path, "exec")
        definitions[path] = {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                imports.add(node.module.split(".")[0])
    local = {path.split("/")[0].removesuffix(".py") for path in bundle["files"]}
    external = imports - local - sys.stdlib_module_names
    if external:
        normalize = lambda name: re.sub(r"[-_.]+", "-", name.lower())
        pinned = {normalize(name) for name in bundle["distributions"]}
        lookup = importlib.metadata.packages_distributions() if pinned else {}
        for name in sorted(external):
            if not pinned.intersection({normalize(item) for item in [name, *lookup.get(name, [])]}):
                raise ValueError(f"Import {name!r} needs a frozen local file or a pinned distribution")
    for target in bundle["callbacks"]:
        node = definitions[target["path"]].get(target["name"])
        if node is None:
            raise ValueError(f"{target['path']} has no top-level synchronous function {target['name']}")
        args = node.args
        positional = len(args.posonlyargs) + len(args.args)
        if (positional - len(args.defaults) > 2 or (positional < 2 and args.vararg is None)
                or any(value is None for value in args.kw_defaults)):
            raise ValueError(f"{target['path']}:{node.name} must accept (ctx, event)")


if __name__ == "__main__":
    try:
        validate(json.load(sys.stdin.buffer))
    except (SyntaxError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({"ok": False, "issue": str(error)}))
    else:
        print(json.dumps({"ok": True}))
