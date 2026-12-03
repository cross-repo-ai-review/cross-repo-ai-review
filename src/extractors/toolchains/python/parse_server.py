"""The Python syntax sidecar of Cross-Repo AI Review (architecture: Stack detection and extractors).

It reads one JSON request per line on stdin and answers with one JSON line on stdout, the syntax
tree of the source it was given. It only ever calls `ast.parse` on text: it never runs, imports or
compiles what it reads, never opens a file, and never touches the network. It is started as
`python -I -S -B` from an empty directory with an empty environment, so nothing of the repo or the
host is on its path. It limits its own memory, and the caller limits its time and kills it.

Protocol, version TREE_FORMAT (part of the parser version, so a change never reuses old trees):

    request   {"id": 1, "file": "pkg/a.py", "source": "x = 1\\n"}   (the file name is only a label)
              {"op": "quit"}
    hello     {"hello": {"treeFormat": 1, "python": "3.14.1", "implementation": "CPython"}}   (first line)
    answer    {"id": 1, "tree": {...}}                 or
              {"id": 1, "issues": [{"line": 3, "column": 5, "message": "..."}]}   (no tree)

A tree node is `{"_": "FunctionDef", <field>: ..., "line": 1, "col": 0, "endLine": 2, "endCol": 4}`.
Columns are UTF-8 byte offsets, as `ast` gives them. An integer too large for a JSON number, a float
that is not finite, bytes, a complex number and Ellipsis are tagged objects (`{"_": "int", ...}`).
"""

import ast
import json
import sys
import warnings

TREE_FORMAT = 1
# Past these a tree is not worth sending: a file this deep or this big is generated or hostile.
MAX_NODES = 400_000
MAX_DEPTH = 150
MAX_SOURCE = 4 * 1024 * 1024
# JSON numbers are doubles on the other side; a bigger integer would silently lose digits.
SAFE_INT = 2**53

_POSITIONS = (("lineno", "line"), ("col_offset", "col"), ("end_lineno", "endLine"), ("end_col_offset", "endCol"))


class TooBig(Exception):
    """The tree has more nodes or is deeper than the limits."""


def _limits():
    """Memory and file limits of this process. A platform that cannot set one is left as it is."""
    try:
        import resource
    except ImportError:
        return
    for name, value in (
        ("RLIMIT_AS", 2 * 1024**3),
        ("RLIMIT_CORE", 0),
        ("RLIMIT_FSIZE", 0),
        ("RLIMIT_NOFILE", 32),
    ):
        try:
            limit = getattr(resource, name)
            resource.setrlimit(limit, (value, value))
        except (AttributeError, ValueError, OSError):
            pass


def _value(v, depth, counter):
    if isinstance(v, ast.AST):
        return _node(v, depth + 1, counter)
    if isinstance(v, list):
        return [_value(item, depth + 1, counter) for item in v]
    if v is None or isinstance(v, (str, bool)):
        return v
    if isinstance(v, int):
        return v if abs(v) < SAFE_INT else {"_": "int", "value": str(v)}
    if isinstance(v, float):
        return v if v == v and v not in (float("inf"), float("-inf")) else {"_": "float", "value": repr(v)}
    if isinstance(v, complex):
        return {"_": "complex", "real": _value(v.real, depth, counter), "imag": _value(v.imag, depth, counter)}
    if isinstance(v, bytes):
        # Latin-1 maps every byte to one character, so the bytes can be read back exactly.
        return {"_": "bytes", "value": v.decode("latin-1")}
    if v is Ellipsis:
        return {"_": "Ellipsis"}
    return {"_": "unknown", "type": type(v).__name__}


def _node(node, depth, counter):
    counter[0] += 1
    if counter[0] > MAX_NODES or depth > MAX_DEPTH:
        raise TooBig()
    out = {"_": type(node).__name__}
    for field in node._fields:
        out[field] = _value(getattr(node, field, None), depth, counter)
    for attr, name in _POSITIONS:
        position = getattr(node, attr, None)
        if position is not None:
            out[name] = position
    return out


def _issue(error):
    line = getattr(error, "lineno", None) or 1
    column = getattr(error, "offset", None) or 0
    message = getattr(error, "msg", None) or str(error) or type(error).__name__
    return {"line": line, "column": column, "message": message[:300]}


def _answer(request):
    source = request.get("source")
    if not isinstance(source, str):
        return {"issues": [{"line": 1, "column": 0, "message": "the request has no source text"}]}
    if len(source) > MAX_SOURCE:
        return {"issues": [{"line": 1, "column": 0, "message": "the file is too large to parse"}]}
    label = request.get("file")
    try:
        tree = ast.parse(source, filename=label if isinstance(label, str) else "<source>", type_comments=True)
        return {"tree": _node(tree, 0, [0])}
    except TooBig:
        return {"issues": [{"line": 1, "column": 0, "message": "the syntax tree is too large or too deeply nested"}]}
    except SyntaxError as error:  # also IndentationError and TabError
        return {"issues": [_issue(error)]}
    except (RecursionError, MemoryError, OverflowError):
        return {"issues": [{"line": 1, "column": 0, "message": "the file is too deeply nested to parse"}]}
    except ValueError as error:  # for example a null byte in the source
        return {"issues": [{"line": 1, "column": 0, "message": str(error)[:300]}]}


def main():
    warnings.simplefilter("ignore")
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.setrecursionlimit(5000)
    _limits()

    def send(message):
        sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    send(
        {
            "hello": {
                "treeFormat": TREE_FORMAT,
                "python": "{}.{}.{}".format(*sys.version_info[:3]),
                "implementation": sys.implementation.name,
            }
        }
    )
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except ValueError:
            send({"id": None, "issues": [{"line": 1, "column": 0, "message": "the request is not JSON"}]})
            continue
        if not isinstance(request, dict):
            send({"id": None, "issues": [{"line": 1, "column": 0, "message": "the request is not an object"}]})
            continue
        if request.get("op") == "quit":
            return
        answer = _answer(request)
        answer["id"] = request.get("id")
        send(answer)


if __name__ == "__main__":
    main()
