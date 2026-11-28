# pycode's helper module, loaded into Pyodide as `_pycode`.
# Runs scripts, notebook cells and the REPL; turns results into rich output;
# provides IntelliSense through Jedi. Everything it prints goes through the
# worker's stdout/stderr handlers; rich output goes through js.pycodeEmit.
import ast
import base64
import builtins
import importlib.util
import inspect
import io
import json
import linecache
import os
import sys
import traceback
import warnings

import js
from pyodide.ffi import can_run_sync, run_sync

KERNEL_FILE = "<pycode-kernel>"
WORKSPACE = "/workspace"
_namespaces = {}
_cell_counter = [0]

os.environ.setdefault("MPLBACKEND", "Agg")
warnings.filterwarnings("ignore", message=".*non-interactive.*")
warnings.filterwarnings("ignore", message=".*Matplotlib is currently using agg.*")


def _emit(kind, payload):
    js.pycodeEmit(kind, json.dumps(payload, default=str))


# ---------------------------------------------------------------- input()

def _read_line(prompt=""):
    sys.stdout.flush()
    sys.stderr.flush()
    if can_run_sync():
        line = run_sync(js.pycodeRequestInput(str(prompt)))
    else:
        line = js.pycodeRequestInputSync(str(prompt))
    if line is None or line is js.undefined:
        raise EOFError("No input (the input was cancelled)")
    return str(line)


def _input(prompt=""):
    if prompt:
        sys.stdout.write(str(prompt))
    return _read_line(str(prompt))


class _Stdin(io.TextIOBase):
    def readable(self):
        return True

    def readline(self, size=-1):
        try:
            return _read_line() + "\n"
        except EOFError:
            return ""

    def read(self, size=-1):
        out = []
        while True:
            line = self.readline()
            if not line:
                break
            out.append(line)
        return "".join(out)

    def isatty(self):
        return True


builtins.input = _input
sys.stdin = _Stdin()


# ---------------------------------------------------------------- rich output

def _mime_bundle(obj):
    data = {}
    if not isinstance(obj, type):
        for meth, mime in (
            ("_repr_html_", "text/html"),
            ("_repr_svg_", "image/svg+xml"),
            ("_repr_png_", "image/png"),
            ("_repr_markdown_", "text/markdown"),
        ):
            fn = getattr(obj, meth, None)
            if callable(fn):
                try:
                    v = fn()
                except Exception:
                    v = None
                if v:
                    if isinstance(v, tuple):
                        v = v[0]
                    data[mime] = base64.b64encode(v).decode() if isinstance(v, bytes) else str(v)
        if not data and hasattr(obj, "savefig") and hasattr(obj, "get_axes"):
            buf = io.BytesIO()
            obj.savefig(buf, format="png", bbox_inches="tight", dpi=100)
            data["image/png"] = base64.b64encode(buf.getvalue()).decode()
    try:
        text = repr(obj)
    except Exception as e:  # noqa: BLE001
        text = f"<repr failed: {e}>"
    data["text/plain"] = text if len(text) < 20000 else text[:20000] + "…"
    return data


def display(*objs):
    """Show objects as rich output (tables, images, HTML) in notebooks."""
    for o in objs:
        _emit("display", {"data": _mime_bundle(o)})


builtins.display = display


def _show_figures(*args, **kwargs):
    plt = sys.modules.get("matplotlib.pyplot")
    if not plt:
        return
    for num in plt.get_fignums():
        fig = plt.figure(num)
        buf = io.BytesIO()
        fig.savefig(buf, format="png", bbox_inches="tight", dpi=100)
        _emit("display", {"data": {"image/png": base64.b64encode(buf.getvalue()).decode(), "text/plain": f"<Figure {num}>"}})
    plt.close("all")


def _need_pyarrow():
    """Imports pyarrow, loading it first if pycode hasn't yet (it loads on demand)."""
    try:
        import pyarrow  # noqa: F401
        return
    except ImportError:
        pass
    from pyodide.ffi import can_run_sync, run_sync
    import pyodide_js

    if not can_run_sync():
        raise ImportError("Parquet support needs pyarrow: add `import pyarrow` at the top of your code and run it again.")
    run_sync(pyodide_js.loadPackage("pyarrow", messageCallback=lambda *_: None))


def _patch_polars(pl):
    """The browser build of Polars has no Parquet reader or writer of its own.
    Route Polars' Parquet functions through pyarrow, so normal Polars code works."""
    try:
        from polars.polars import PyLazyFrame

        if hasattr(PyLazyFrame, "new_from_parquet"):
            return
    except Exception:
        pass
    import functools

    orig_read = pl.read_parquet

    @functools.wraps(orig_read)
    def read_parquet(source, *args, columns=None, n_rows=None, use_pyarrow=True, **kwargs):
        _need_pyarrow()
        import pyarrow.parquet as pq

        if isinstance(source, (list, tuple)):
            return pl.concat([read_parquet(s, columns=columns) for s in source]).head(n_rows) if n_rows else pl.concat([read_parquet(s, columns=columns) for s in source])
        cols = columns if columns is None or isinstance(columns, (list, tuple)) else [columns]
        df = pl.from_arrow(pq.read_table(source, columns=cols))
        return df.head(n_rows) if n_rows is not None else df

    @functools.wraps(pl.scan_parquet)
    def scan_parquet(source, *args, n_rows=None, **kwargs):
        return read_parquet(source, n_rows=n_rows).lazy()

    orig_write = pl.DataFrame.write_parquet

    @functools.wraps(orig_write)
    def write_parquet(self, file, *args, **kwargs):
        _need_pyarrow()
        kwargs["use_pyarrow"] = True
        for k in ("statistics", "row_group_size", "data_page_size", "partition_by", "partition_chunk_size_bytes", "storage_options", "credential_provider", "retries", "metadata", "mkdir"):
            kwargs.pop(k, None)
        return orig_write(self, file, *args, **kwargs)

    def sink_parquet(self, path, *args, **kwargs):
        return write_parquet(self.collect(), path, compression=kwargs.get("compression", "zstd"))

    pl.read_parquet = read_parquet
    pl.scan_parquet = scan_parquet
    pl.DataFrame.write_parquet = write_parquet
    pl.LazyFrame.sink_parquet = sink_parquet
    try:
        import polars.io as pio

        pio.read_parquet = read_parquet
        pio.scan_parquet = scan_parquet
    except Exception:
        pass


def _patch_pyplot(module):
    module.show = _show_figures


_PATCHES = {"matplotlib.pyplot": _patch_pyplot, "polars": _patch_polars}


class _ImportHook:
    """Adjusts a few libraries for the browser right after they're imported:
    plt.show() sends figures to pycode, and Polars gets working Parquet I/O."""

    def find_spec(self, name, path, target=None):
        patch = _PATCHES.get(name)
        if patch is None:
            return None
        sys.meta_path.remove(self)
        try:
            spec = importlib.util.find_spec(name)
        finally:
            sys.meta_path.insert(0, self)
        if spec is None or spec.loader is None:
            return spec
        original = spec.loader.exec_module

        def exec_module(module):
            original(module)
            try:
                patch(module)
            except Exception as e:  # never break the import itself
                sys.stderr.write(f"pycode: could not adjust {name}: {e}\n")

        spec.loader.exec_module = exec_module
        return spec


sys.meta_path.insert(0, _ImportHook())


# ---------------------------------------------------------------- errors

def _report(exc):
    """Prints a traceback without pycode's own frames."""
    tb = exc.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename == KERNEL_FILE:
        tb = tb.tb_next
    exc.__traceback__ = tb
    lines = traceback.format_exception(type(exc), exc, tb)
    sys.stderr.write("".join(lines))
    _emit("error", {"ename": type(exc).__name__, "evalue": str(exc)})


def _register_source(filename, code):
    linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)


async def _execute(code_obj, ns):
    result = eval(code_obj, ns)
    if inspect.iscoroutine(result):
        result = await result
    return result


FLAGS = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT


# ---------------------------------------------------------------- notebooks

def _new_namespace(nb):
    return {"__name__": "__main__", "__builtins__": builtins, "display": display}


async def run_cell(nb, code):
    """Runs one notebook cell; the last expression is displayed. Returns True on success."""
    ns = _namespaces.setdefault(nb, _new_namespace(nb))
    _cell_counter[0] += 1
    filename = f"<cell {_cell_counter[0]}>"
    _register_source(filename, code)
    nb_dir = os.path.dirname(nb) or WORKSPACE
    old_cwd = os.getcwd()
    try:
        if os.path.isdir(nb_dir):
            os.chdir(nb_dir)
        tree = ast.parse(code, filename=filename, mode="exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        await _execute(compile(tree, filename, "exec", flags=FLAGS), ns)
        if last is not None:
            value = await _execute(compile(last, filename, "eval", flags=FLAGS), ns)
            if value is not None:
                ns["_"] = value
                plt = sys.modules.get("matplotlib.pyplot")
                is_artist = type(value).__module__.startswith("matplotlib") and plt is not None and plt.get_fignums()
                if not is_artist:
                    _emit("result", {"data": _mime_bundle(value)})
        return True
    except SystemExit:
        return True
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return False
    finally:
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()
        try:
            os.chdir(old_cwd)
        except OSError:
            pass


def restart(nb):
    _namespaces.pop(nb, None)


# ---------------------------------------------------------------- scripts

def _forget_workspace_modules():
    """So that editing helper.py takes effect on the next run."""
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, "__file__", None) or ""
        if f.startswith(WORKSPACE):
            del sys.modules[name]


async def run_script(path, argv):
    """Runs a .py file like `python path args`. Returns the exit code."""
    path = os.path.abspath(path)
    with open(path, encoding="utf-8") as f:
        code = f.read()
    _register_source(path, code)
    ns = {"__name__": "__main__", "__file__": path, "__builtins__": builtins}
    old_argv, old_path = sys.argv, list(sys.path)
    sys.argv = [path, *argv]
    sys.path.insert(0, os.path.dirname(path))
    _forget_workspace_modules()
    try:
        await _execute(compile(code, path, "exec", flags=FLAGS), ns)
        return 0
    except SystemExit as e:
        if e.code is None or e.code == 0:
            return 0
        if isinstance(e.code, int):
            return e.code
        sys.stderr.write(f"{e.code}\n")
        return 1
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return 1
    finally:
        sys.argv, sys.path[:] = old_argv, old_path
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()


async def run_code(code, argv=()):
    """`python -c "code"`."""
    filename = "<string>"
    _register_source(filename, code)
    ns = {"__name__": "__main__", "__builtins__": builtins}
    old_argv = sys.argv
    sys.argv = ["-c", *argv]
    try:
        await _execute(compile(code, filename, "exec", flags=FLAGS), ns)
        return 0
    except SystemExit as e:
        return e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return 1
    finally:
        sys.argv = old_argv
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()


async def run_module(module, argv):
    """`python -m module args` (pure-Python modules only)."""
    import runpy

    old_argv = sys.argv
    sys.argv = [module, *argv]
    try:
        runpy.run_module(module, run_name="__main__", alter_sys=True)
        return 0
    except SystemExit as e:
        return e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return 1
    finally:
        sys.argv = old_argv
        sys.stdout.flush()
        sys.stderr.flush()


# ---------------------------------------------------------------- REPL

_console = None


def repl_start():
    global _console
    import code

    _console = code.InteractiveConsole({"__name__": "__console__", "__builtins__": builtins})
    return f"Python {sys.version.split()[0]} (pycode, running in your browser)\nType exit() or press Ctrl+D to leave."


async def repl_push(line):
    """Returns 'more', 'done' or 'exit'."""
    try:
        more = _console.push(line)
        return "more" if more else "done"
    except SystemExit:
        return "exit"
    finally:
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()


# ---------------------------------------------------------------- variables

def variables(nb):
    ns = _namespaces.get(nb, {})
    out = []
    for name, v in ns.items():
        if name.startswith("_") or name in ("display", "In", "Out"):
            continue
        if inspect.ismodule(v) or inspect.isfunction(v) or inspect.isclass(v) or inspect.isbuiltin(v):
            continue
        t = type(v)
        tname = t.__name__ if t.__module__ in ("builtins",) else f"{t.__module__.split('.')[0]}.{t.__name__}"
        size = ""
        shape = getattr(v, "shape", None)
        if isinstance(shape, tuple):
            size = " × ".join(str(s) for s in shape)
        elif hasattr(v, "__len__") and not isinstance(v, (str, bytes)):
            try:
                size = str(len(v))
            except Exception:  # noqa: BLE001
                pass
        elif isinstance(v, str):
            size = str(len(v))
        try:
            preview = repr(v)
        except Exception:  # noqa: BLE001
            preview = "?"
        preview = " ".join(preview.split())
        out.append({"name": name, "type": tname, "size": size, "value": preview[:160]})
    return json.dumps(out)


# ---------------------------------------------------------------- IntelliSense (Jedi)

_last = {"completions": []}


def _script(source, path, nb):
    import jedi

    if nb is not None:
        return jedi.Interpreter(source, [_namespaces.get(nb, {})])
    return jedi.Script(source, path=path or None, project=jedi.Project(WORKSPACE))


def complete(source, line, col, path=None, nb=None):
    try:
        comps = _script(source, path, nb).complete(line, col)
    except Exception:  # noqa: BLE001
        return "[]"
    _last["completions"] = comps[:300]
    return json.dumps(
        [{"label": c.name, "kind": c.type, "insert": c.name, "detail": c.description} for c in comps[:300]]
    )


def completion_doc(index):
    try:
        c = _last["completions"][index]
        sigs = c.get_signatures()
        sig = sigs[0].to_string() if sigs else ""
        doc = c.docstring(raw=True)
        return json.dumps({"signature": sig, "doc": doc[:3000]})
    except Exception:  # noqa: BLE001
        return json.dumps({"signature": "", "doc": ""})


def hover(source, line, col, path=None, nb=None):
    try:
        script = _script(source, path, nb)
        names = script.help(line, col) or script.infer(line, col)
    except Exception:  # noqa: BLE001
        return "null"
    for n in names:
        try:
            sigs = n.get_signatures()
            sig = sigs[0].to_string() if sigs else ""
            doc = n.docstring(raw=True)
            if not (sig or doc):
                continue
            kind = n.type
            full = n.full_name or n.name
            return json.dumps({"kind": kind, "name": full, "signature": sig, "doc": doc[:4000]})
        except Exception:  # noqa: BLE001
            continue
    return "null"


def signatures(source, line, col, path=None, nb=None):
    try:
        sigs = _script(source, path, nb).get_signatures(line, col)
    except Exception:  # noqa: BLE001
        return "[]"
    out = []
    for s in sigs[:5]:
        try:
            out.append(
                {
                    "label": s.to_string(),
                    "params": [p.to_string() for p in s.params],
                    "index": s.index,
                    "doc": s.docstring(raw=True)[:2000],
                }
            )
        except Exception:  # noqa: BLE001
            pass
    return json.dumps(out)


def definition(source, line, col, path=None, nb=None):
    try:
        names = _script(source, path, nb).goto(line, col, follow_imports=True)
    except Exception:  # noqa: BLE001
        return "null"
    for n in names:
        p = str(n.module_path) if n.module_path else None
        if p and p.startswith(WORKSPACE) and n.line:
            return json.dumps({"path": p, "line": n.line, "column": n.column})
        if p is None and n.line and nb is None:
            return json.dumps({"path": path, "line": n.line, "column": n.column})
    return "null"
