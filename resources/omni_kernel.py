"""Omni Agent Python session: a minimal persistent kernel driven over stdin/stdout.

Each request is one JSON line {"id": n, "code": "..."}; each reply is one line
prefixed with \\x1eOMNI followed by JSON. Variables persist between requests
(like a notebook). The value of a trailing expression is returned, matplotlib
figures are saved as PNG files.
"""
import ast
import contextlib
import io
import json
import os
import sys
import traceback

os.environ.setdefault("MPLBACKEND", "Agg")
MARK = "\x1eOMNI"
FIG_DIR = sys.argv[1] if len(sys.argv) > 1 else os.path.join(".omni", "figures")
_real_stdout = sys.stdout
_ns = {"__name__": "__main__"}
_fig_count = 0


def _repr(v):
    try:
        mod = type(v).__module__ or ""
        if mod.startswith("pandas"):
            import pandas as pd

            with pd.option_context("display.max_rows", 40, "display.max_columns", 30, "display.width", 200):
                text = v.to_string(max_rows=40, max_cols=30) if hasattr(v, "to_string") else repr(v)
            shape = getattr(v, "shape", None)
            return (f"{type(v).__name__} shape={shape}\n" if shape is not None else "") + text
    except Exception:
        pass
    text = repr(v)
    return text if len(text) <= 20000 else text[:20000] + "\n... (truncated)"


def _save_figures():
    global _fig_count
    if "matplotlib.pyplot" not in sys.modules:
        return []
    import matplotlib.pyplot as plt

    paths = []
    for num in plt.get_fignums():
        fig = plt.figure(num)
        _fig_count += 1
        os.makedirs(FIG_DIR, exist_ok=True)
        p = os.path.abspath(os.path.join(FIG_DIR, f"figure_{os.getpid()}_{_fig_count}.png"))
        fig.savefig(p, dpi=110, bbox_inches="tight")
        paths.append(p)
    plt.close("all")
    return paths


def run(code):
    out, err = io.StringIO(), io.StringIO()
    result, error = None, None
    try:
        tree = ast.parse(code, "<cell>", "exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(tree, "<cell>", "exec"), _ns)
            if last is not None:
                value = eval(compile(last, "<cell>", "eval"), _ns)
                if value is not None:
                    result = _repr(value)
    except BaseException:  # noqa: BLE001 - report everything, including SystemExit
        etype, evalue, tb = sys.exc_info()
        if isinstance(evalue, SyntaxError):
            # Show the user's faulty line, not the kernel's ast.parse frames.
            error = "".join(traceback.format_exception_only(etype, evalue))
        else:
            # Drop kernel frames from the traceback.
            error = "".join(traceback.format_exception(etype, evalue, tb.tb_next if tb else None, limit=8))
    try:
        figures = _save_figures()
    except Exception as e:  # noqa: BLE001
        figures = []
        err.write(f"(could not save figures: {e})\n")
    return {
        "ok": error is None,
        "stdout": out.getvalue()[-30000:],
        "stderr": err.getvalue()[-10000:],
        "result": result,
        "error": error,
        "figures": figures,
    }


def main():
    _real_stdout.write(MARK + json.dumps({"id": 0, "ready": True, "python": sys.version.split()[0]}) + "\n")
    _real_stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            reply = run(req.get("code", ""))
            reply["id"] = req.get("id")
        except Exception as e:  # noqa: BLE001
            reply = {"id": None, "ok": False, "error": f"kernel error: {e}"}
        _real_stdout.write(MARK + json.dumps(reply) + "\n")
        _real_stdout.flush()


if __name__ == "__main__":
    main()
