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
import re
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
        # Interactive charts (Plotly, Altair/Vega-Lite) describe themselves as JSON.
        fn = getattr(obj, "_repr_mimebundle_", None)
        if callable(fn):
            try:
                try:
                    bundle = fn(include=None, exclude=None)
                except TypeError:
                    bundle = fn()
                if isinstance(bundle, tuple):
                    bundle = bundle[0]
                for k, v in (bundle or {}).items():
                    if k == "application/vnd.plotly.v1+json" or re.fullmatch(r"application/vnd\.vega(lite)?\.v\d+[+.]json", k):
                        data[k] = v
                    elif k in ("text/html", "image/png", "image/svg+xml") and k not in data:
                        data[k] = v
            except Exception as e:  # noqa: BLE001
                # Say why instead of silently showing only the text fallback.
                sys.stderr.write(f"Couldn't draw this {type(obj).__name__}: {type(e).__name__}: {e}\n")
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


def _polars_kwargs(fn, kwargs):
    """Keeps only the keyword arguments that fn accepts."""
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return kwargs
    return {k: v for k, v in kwargs.items() if k in params}


def _polars_sources(source):
    import glob as _glob

    items = source if isinstance(source, (list, tuple)) else [source]
    out = []
    for s in items:
        if isinstance(s, (str, os.PathLike)) and any(c in str(s) for c in "*?["):
            out.extend(sorted(_glob.glob(str(s), recursive=True)))
        else:
            out.append(s)
    return out


def _patch_polars(pl):
    """The browser build of Polars leaves out its streaming engine and its Parquet/NDJSON
    readers. Lazy queries on in-memory data work, but scanning files, sinking and
    engine="streaming" don't. Route those through the parts that do work (eager readers,
    pyarrow), so ordinary Polars code runs unchanged. Results are the same; files are
    read fully into memory first, which is fine for class-sized data."""
    try:
        from polars.polars import PyLazyFrame

        if hasattr(PyLazyFrame, "new_from_parquet"):
            return  # a full build: nothing to do
    except Exception:
        pass
    import functools
    import io
    import json as _json

    def concat(frames, n_rows):
        df = frames[0] if len(frames) == 1 else pl.concat(frames, how="diagonal_relaxed")
        return df.head(n_rows) if n_rows is not None else df

    # ---- Parquet (pyarrow)
    def read_parquet(source, *args, columns=None, n_rows=None, **kwargs):
        _need_pyarrow()
        import pyarrow.parquet as pq

        cols = columns if columns is None or isinstance(columns, (list, tuple)) else [columns]
        return concat([pl.from_arrow(pq.read_table(s, columns=cols)) for s in _polars_sources(source)], n_rows)

    def scan_parquet(source, *args, n_rows=None, **kwargs):
        return read_parquet(source, n_rows=n_rows).lazy()

    orig_write_parquet = pl.DataFrame.write_parquet

    def write_parquet(self, file, *args, compression="zstd", compression_level=None, **kwargs):
        _need_pyarrow()
        import pyarrow.parquet as pq

        pq.write_table(self.to_arrow(), file, compression=compression, compression_level=compression_level)

    # ---- CSV (the eager reader works; scanning doesn't)
    orig_read_csv = pl.read_csv

    def scan_csv(source, *args, n_rows=None, **kwargs):
        kw = _polars_kwargs(orig_read_csv, kwargs)
        return concat([orig_read_csv(s, **kw) for s in _polars_sources(source)], n_rows).lazy()

    # ---- NDJSON (parse in Python)
    def read_ndjson(source, *args, n_rows=None, schema=None, schema_overrides=None, **kwargs):
        frames = []
        for s in _polars_sources(source):
            if isinstance(s, (bytes, bytearray)):
                text = bytes(s).decode()
            elif hasattr(s, "read"):
                text = s.read()
                text = text.decode() if isinstance(text, bytes) else text
            else:
                with open(s, encoding="utf-8") as f:
                    text = f.read()
            rows = [_json.loads(line) for line in text.splitlines() if line.strip()]
            frames.append(pl.from_dicts(rows, schema=schema, schema_overrides=schema_overrides, infer_schema_length=None))
        return concat(frames, n_rows)

    def scan_ndjson(source, *args, n_rows=None, schema=None, schema_overrides=None, **kwargs):
        return read_ndjson(source, n_rows=n_rows, schema=schema, schema_overrides=schema_overrides).lazy()

    def write_ndjson(self, file=None, *args, **kwargs):
        text = "".join(_json.dumps(r, default=str) + "\n" for r in self.iter_rows(named=True))
        if file is None:
            return text
        if hasattr(file, "write"):
            file.write(text)
        else:
            with open(file, "w", encoding="utf-8") as f:
                f.write(text)

    # ---- collect / sinks
    orig_collect = pl.LazyFrame.collect

    @functools.wraps(orig_collect)
    def collect(self, *args, engine="auto", streaming=False, background=False, **kwargs):
        return orig_collect(self, *args, engine="in-memory" if engine in ("streaming", "gpu") else engine, **kwargs)

    orig_collect_all = pl.collect_all

    @functools.wraps(orig_collect_all)
    def collect_all(lazy_frames, *args, engine="auto", streaming=False, **kwargs):
        return [collect(lf, **_polars_kwargs(orig_collect, kwargs)) for lf in lazy_frames]

    def sink(writer):
        """Collect first, then write. Native sinks work on in-memory frames (and Polars'
        own write_csv/write_ipc use them), so keep those; replace only the missing ones."""
        native = getattr(pl.LazyFrame, "sink_" + writer[len("write_"):], None)

        def method(self, path, *args, **kwargs):
            df = collect(self)
            if native is not None and writer == "write_csv":
                return native(df.lazy(), path, *args, **kwargs)
            fn = getattr(df, writer)
            return fn(path, **_polars_kwargs(fn, kwargs))

        return method

    # ---- Arrow IPC / Feather (pyarrow)
    def write_ipc(self, file, *args, compression="uncompressed", **kwargs):
        _need_pyarrow()
        import pyarrow.feather as feather

        feather.write_feather(self.to_arrow(), file, compression=None if compression in (None, "uncompressed") else compression)

    def read_ipc(source, *args, columns=None, n_rows=None, **kwargs):
        _need_pyarrow()
        import pyarrow.feather as feather

        cols = columns if columns is None or isinstance(columns, (list, tuple)) else [columns]
        return concat([pl.from_arrow(feather.read_table(s, columns=cols)) for s in _polars_sources(source)], n_rows)

    def scan_ipc(source, *args, n_rows=None, **kwargs):
        return read_ipc(source, n_rows=n_rows).lazy()

    pl.DataFrame.write_ipc = write_ipc
    pl.read_ipc = read_ipc
    pl.scan_ipc = scan_ipc

    # ---- JSON (row-oriented, like Polars' own format)
    from polars.polars import PyDataFrame

    def write_json(self, file=None, *args, **kwargs):
        text = _json.dumps(list(self.iter_rows(named=True)), default=str)
        if file is None:
            return text
        if hasattr(file, "write"):
            file.write(text)
        else:
            with open(file, "w", encoding="utf-8") as f:
                f.write(text)

    orig_read_json = pl.read_json

    def read_json(source, *args, schema=None, schema_overrides=None, infer_schema_length=None, **kwargs):
        try:
            return orig_read_json(source, *args, schema=schema, schema_overrides=schema_overrides, **kwargs)
        except (AttributeError, BaseException) as e:
            if isinstance(e, (KeyboardInterrupt, SystemExit)):
                raise
        if hasattr(source, "read"):
            text = source.read()
        elif isinstance(source, (bytes, bytearray)):
            text = bytes(source)
        else:
            with open(source, encoding="utf-8") as f:
                text = f.read()
        data = _json.loads(text)
        return pl.from_dicts(data if isinstance(data, list) else [data], schema=schema, schema_overrides=schema_overrides, infer_schema_length=None)

    if not hasattr(PyDataFrame, "write_json"):
        pl.DataFrame.write_json = write_json
    if not hasattr(PyDataFrame, "read_json"):
        pl.read_json = read_json

    pl.read_parquet = read_parquet
    pl.scan_parquet = scan_parquet
    pl.scan_csv = scan_csv
    pl.read_ndjson = read_ndjson
    pl.scan_ndjson = scan_ndjson
    pl.collect_all = collect_all
    pl.DataFrame.write_parquet = functools.wraps(orig_write_parquet)(write_parquet)
    pl.DataFrame.write_ndjson = write_ndjson
    pl.LazyFrame.collect = collect
    pl.LazyFrame.sink_parquet = sink("write_parquet")
    pl.LazyFrame.sink_csv = sink("write_csv")
    pl.LazyFrame.sink_ndjson = sink("write_ndjson")
    pl.LazyFrame.sink_ipc = sink("write_ipc")
    for mod in ("polars.io", "polars.io.parquet", "polars.io.csv", "polars.io.ndjson", "polars.io.ipc"):
        m = sys.modules.get(mod)
        if m is None:
            continue
        for name, fn in (("read_parquet", read_parquet), ("scan_parquet", scan_parquet), ("scan_csv", scan_csv), ("read_ndjson", read_ndjson), ("scan_ndjson", scan_ndjson), ("read_ipc", read_ipc), ("scan_ipc", scan_ipc)):
            if hasattr(m, name):
                setattr(m, name, fn)


def _patch_pyplot(module):
    module.show = _show_figures


def _patch_plotly_io(pio):
    """Plotly figures show as interactive charts: fig.show() and a cell's last value."""
    try:
        pio.renderers.default = "plotly_mimetype"
        from plotly.basedatatypes import BaseFigure

        BaseFigure.show = lambda self, *args, **kwargs: display(self)
    except Exception:  # noqa: BLE001
        pass


def _patch_altair(alt):
    try:
        alt.renderers.enable("mimetype")
    except Exception:  # noqa: BLE001
        pass
    try:
        alt.Chart.show = lambda self, *args, **kwargs: display(self)
    except Exception:  # noqa: BLE001
        pass


_PATCHES = {"matplotlib.pyplot": _patch_pyplot, "polars": _patch_polars, "plotly.io": _patch_plotly_io, "altair": _patch_altair}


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


_import_map = {}


def set_import_map(data):
    """{import name: package name} for every package pycode can load (from Pyodide's lock file)."""
    _import_map.update(json.loads(data))


class _AutoLoader:
    """Loads a bundled package the moment Python asks for it, even when the import is
    hidden inside a library (pandas loads pyarrow for Parquet and openpyxl for Excel
    only when needed). Runs last, so only for modules that aren't loaded yet."""

    def find_spec(self, name, path, target=None):
        if "." in name or name not in _import_map:
            return None
        try:
            from pyodide.ffi import can_run_sync, run_sync
            import pyodide_js

            if not can_run_sync():
                return None
            run_sync(pyodide_js.loadPackage(_import_map[name], messageCallback=lambda *_: None))
        except Exception:  # noqa: BLE001
            return None
        importlib.invalidate_caches()
        sys.meta_path.remove(self)
        try:
            return importlib.util.find_spec(name)
        finally:
            sys.meta_path.append(self)


sys.meta_path.append(_AutoLoader())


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
    hint = _hint(exc) if "_hint" in globals() else None
    if hint:
        sys.stderr.flush()
        if _in_cell[0]:
            _emit("display", {"data": {"text/markdown": hint, "text/plain": hint}, "metadata": {"pycode": "hint"}})
        else:
            plain = re.sub(r"`([^`]*)`", "\x1b[1m\\1\x1b[22m", hint)
            sys.stderr.write(f"\x1b[36m\x1b[1mHint:\x1b[22m {plain}\x1b[0m\n")


_in_cell = [False]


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


# ---- notebook magics: %%sql, %pip / !pip, %%time, %time, %timeit, %matplotlib

_sql_connections = {}
_MAGIC_LINE = re.compile(r"^(\s*)(%|!)(\w+)(.*)$")


def _is_frame(v):
    mod = type(v).__module__
    return (mod.startswith("pandas") and type(v).__name__ == "DataFrame") or (mod.startswith("polars") and type(v).__name__ in ("DataFrame", "LazyFrame")) or (mod.startswith("pyarrow") and type(v).__name__ == "Table")


def _sql_connection(nb):
    import duckdb

    con = _sql_connections.get(nb)
    if con is None:
        con = _sql_connections[nb] = duckdb.connect()
    return con


def _sql_cell(nb, ns, header, query):
    """%%sql [name]: runs DuckDB SQL. DataFrames in the notebook are tables, CSV/Parquet
    files can be queried by path, and the result is shown (and stored in `name`)."""
    con = _sql_connection(nb)
    for name, v in list(ns.items()):
        if not name.startswith("_") and _is_frame(v):
            try:
                con.register(name, v)
            except Exception:  # noqa: BLE001
                pass
    target = header.split()[0] if header.split() else None
    if target and not target.isidentifier():
        raise SyntaxError(f"%%sql: '{target}' isn't a valid variable name (use  %%sql result_name)")
    rel = con.sql(query)
    if rel is None:
        return None
    df = rel.df()
    if target:
        ns[target] = df
    return df


def sql_schema(nb):
    """Tables a %%sql cell can use, for SQL completions: {name: [columns]}."""
    ns = _namespaces.get(nb, {})
    out = {}
    for name, v in ns.items():
        if not name.startswith("_") and _is_frame(v):
            try:
                out[name] = [str(c) for c in (v.columns if not hasattr(v, "column_names") else v.column_names)]
            except Exception:  # noqa: BLE001
                out[name] = []
    con = _sql_connections.get(nb)
    if con is not None:
        try:
            for (t,) in con.sql("select table_name from information_schema.tables where table_type = 'BASE TABLE'").fetchall():
                out.setdefault(t, [c for (c,) in con.sql(f"select column_name from information_schema.columns where table_name = '{t}'").fetchall()])
        except Exception:  # noqa: BLE001
            pass
    return json.dumps(out)


async def _pycode_pip(args):
    import micropip

    if not args or args[0] != "install":
        print("In notebooks pycode supports:  %pip install <package>")
        return
    names = [a for a in args[1:] if not a.startswith("-")]
    print(f"Installing {', '.join(names)}…")
    await micropip.install(names)
    print(f"Successfully installed {', '.join(names)}")


def _timeit(stmt, ns):
    import timeit

    t = timeit.Timer(stmt, globals=ns)
    number, _ = t.autorange()
    best = min(t.repeat(repeat=5, number=number)) / number
    unit, scale = ("s", 1) if best >= 1 else ("ms", 1e3) if best >= 1e-3 else ("µs", 1e6) if best >= 1e-6 else ("ns", 1e9)
    print(f"{best * scale:.3g} {unit} per loop (best of 5, {number} loop{'s' if number != 1 else ''} each)")


def _translate_magics(code):
    """Rewrites IPython-style magic lines into plain Python. Returns (code, cell_magic)."""
    stripped = code.lstrip()
    if stripped.startswith("%%"):
        first, _, rest = stripped.partition("\n")
        name, _, header = first[2:].partition(" ")
        return rest, (name.strip(), header.strip())
    out = []
    for line in code.split("\n"):
        m = _MAGIC_LINE.match(line)
        if not m:
            out.append(line)
            continue
        indent, sigil, name, rest = m.groups()
        args = rest.split()
        if name == "pip" or (sigil == "!" and name in ("pip", "pip3")):
            out.append(f"{indent}await _pycode_pip({args!r})")
        elif sigil == "%" and name == "matplotlib":
            out.append(f"{indent}pass  # charts show automatically in pycode")
        elif sigil == "%" and name == "time":
            out.append(f"{indent}_pycode_t0 = __import__('time').perf_counter(); {rest.strip()}; print(f'Wall time: {{(__import__(\"time\").perf_counter() - _pycode_t0) * 1000:.1f}} ms')")
        elif sigil == "%" and name == "timeit":
            out.append(f"{indent}_pycode_timeit({rest.strip()!r}, globals())")
        elif sigil == "!":
            out.append(f"{indent}print('Shell commands with ! only support pip in notebooks. Use the terminal for other commands.')")
        else:
            out.append(f"{indent}raise NotImplementedError('pycode notebooks support %pip, %%sql, %time, %%time, %timeit and %matplotlib. %{name} isn\\'t supported.')")
    return "\n".join(out), None


_hint_fallback = [None]


async def run_cell(nb, code):
    """Runs one notebook cell; the last expression is displayed. Returns True on success."""
    ns = _namespaces.setdefault(nb, _new_namespace(nb))
    ns.setdefault("_pycode_pip", _pycode_pip)
    ns.setdefault("_pycode_timeit", _timeit)
    _hint_fallback[0] = ns
    _cell_counter[0] += 1
    filename = f"<cell {_cell_counter[0]}>"
    nb_dir = os.path.dirname(nb) or WORKSPACE
    old_cwd = os.getcwd()
    _in_cell[0] = True
    started = None
    try:
        if os.path.isdir(nb_dir):
            os.chdir(nb_dir)
        code, cell_magic = _translate_magics(code)
        if cell_magic and cell_magic[0] == "sql":
            value = _sql_cell(nb, ns, cell_magic[1], code)
            if value is not None:
                _emit("result", {"data": _mime_bundle(value)})
            return True
        if cell_magic and cell_magic[0] == "time":
            import time as _time

            started = _time.perf_counter()
        elif cell_magic:
            raise NotImplementedError(f"pycode notebooks support %%sql and %%time cells; %%{cell_magic[0]} isn't supported.")
        _register_source(filename, code)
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
        if started is not None:
            import time as _time

            print(f"Wall time: {(_time.perf_counter() - started) * 1000:.1f} ms")
        _in_cell[0] = False
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()
        try:
            os.chdir(old_cwd)
        except OSError:
            pass


async def run_check(nb, code):
    """Runs an exercise's hidden check against the notebook's variables.
    Returns JSON {ok, message}. The check uses `assert`s; their messages are shown."""
    ns = _namespaces.get(nb)
    if ns is None:
        return json.dumps({"ok": False, "message": "Run your code first, then press Check."})
    env = dict(ns)
    nb_dir = os.path.dirname(nb) or WORKSPACE
    old_cwd = os.getcwd()
    try:
        if os.path.isdir(nb_dir):
            os.chdir(nb_dir)
        await _execute(compile(code, "<check>", "exec", flags=FLAGS), env)
        return json.dumps({"ok": True, "message": ""})
    except AssertionError as e:
        return json.dumps({"ok": False, "message": str(e) or "Not quite yet. Check your answer and try again."})
    except NameError as e:
        m = re.search(r"name '([^']+)'", str(e))
        name = m.group(1) if m else "?"
        return json.dumps({"ok": False, "message": f"There's no variable called `{name}` yet. Store your answer in `{name}` and run the cell."})
    except BaseException as e:  # noqa: BLE001
        return json.dumps({"ok": False, "message": f"The check couldn't run your answer: {type(e).__name__}: {e}"})
    finally:
        try:
            os.chdir(old_cwd)
        except OSError:
            pass


def restart(nb):
    _namespaces.pop(nb, None)
    con = _sql_connections.pop(nb, None)
    if con is not None:
        try:
            con.close()
        except Exception:  # noqa: BLE001
            pass


# ---------------------------------------------------------------- scripts

def _forget_workspace_modules():
    """So that editing helper.py takes effect on the next run."""
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, "__file__", None) or ""
        if f.startswith((WORKSPACE, "/local/")):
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

    class _Console(code.InteractiveConsole):
        def _explain(self):
            exc = getattr(sys, "last_exc", None) or getattr(sys, "last_value", None)
            hint = _hint(exc) if exc is not None and "_hint" in globals() else None
            if hint:
                plain = re.sub(r"`([^`]*)`", "\x1b[1m\\1\x1b[22m", hint)
                sys.stderr.write(f"\x1b[36m\x1b[1mHint:\x1b[22m {plain}\x1b[0m\n")

        def showtraceback(self):
            super().showtraceback()
            self._explain()

        def showsyntaxerror(self, filename=None, **kwargs):
            super().showsyntaxerror(filename, **kwargs)
            self._explain()

    _console = _Console({"__name__": "__console__", "__builtins__": builtins})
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
        mod = t.__module__
        table = (mod.startswith(("pandas", "polars")) and t.__name__ in ("DataFrame", "Series", "LazyFrame")) or (mod.startswith("pyarrow") and t.__name__ == "Table") or (mod.startswith("numpy") and getattr(v, "ndim", 0) in (1, 2))
        out.append({"name": name, "type": tname, "size": size, "value": preview[:160], "table": bool(table)})
    return json.dumps(out)


# ---------------------------------------------------------------- data viewer

_file_frames = {}


def _to_pandas(obj):
    import pandas as pd

    mod = type(obj).__module__
    name = type(obj).__name__
    if mod.startswith("pandas") and name == "DataFrame":
        return obj
    if mod.startswith("pandas") and name == "Series":
        return obj.to_frame(name=obj.name if obj.name is not None else "value")
    if mod.startswith("polars"):
        if name == "LazyFrame":
            obj = obj.collect()
        if name == "Series":
            obj = obj.to_frame()
        return pd.DataFrame(obj.to_dict(as_series=False))
    if mod.startswith("pyarrow"):
        return obj.to_pandas()
    if mod.startswith("numpy") and getattr(obj, "ndim", 0) in (1, 2):
        return pd.DataFrame(obj)
    raise TypeError(f"Can't show a {name} as a table.")


def _file_frame(path, sheet=None):
    """Reads a data file into pandas (cached until the file changes). Returns (df, sheets)."""
    import pandas as pd

    st = os.stat(path)
    key = (path, sheet)
    cached = _file_frames.get(key)
    if cached and cached[0] == st.st_mtime:
        return cached[1], cached[2]
    ext = os.path.splitext(path)[1].lower()
    sheets = None
    if ext in (".xlsx", ".xlsm", ".xls"):
        xl = pd.ExcelFile(path)
        sheets = xl.sheet_names
        df = xl.parse(sheet if sheet in sheets else sheets[0])
    elif ext == ".parquet":
        df = pd.read_parquet(path)
    elif ext in (".feather", ".arrow", ".ipc"):
        df = pd.read_feather(path)
    elif ext in (".jsonl", ".ndjson"):
        df = pd.read_json(path, lines=True)
    elif ext == ".json":
        try:
            df = pd.read_json(path)
        except ValueError:
            df = pd.read_json(path, lines=True)
    elif ext == ".tsv":
        df = pd.read_csv(path, sep="\t")
    else:
        df = pd.read_csv(path)
    _file_frames[key] = (st.st_mtime, df, sheets)
    return df, sheets


def _cell_text(v):
    if v is None:
        return None
    try:
        import pandas as pd

        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(v, float):
        return f"{v:.6g}" if abs(v) < 1e15 else repr(v)
    s = str(v)
    return s if len(s) <= 500 else s[:500] + "…"


def frame_page(spec_json):
    """One page of a DataFrame for the table viewer.
    spec: {nb, name} for a notebook variable or {file, sheet}; plus offset, limit, sort, desc, query."""
    spec = json.loads(spec_json)
    sheets = None
    if spec.get("file"):
        df, sheets = _file_frame(spec["file"], spec.get("sheet"))
    else:
        ns = _namespaces.get(spec["nb"], {})
        if spec["name"] not in ns:
            return json.dumps({"error": f"`{spec['name']}` doesn't exist any more. Run the notebook again."})
        df = _to_pandas(ns[spec["name"]])
    total = len(df)
    view = df
    query = (spec.get("query") or "").strip()
    if query:
        mask = view.astype(str).apply(lambda c: c.str.contains(query, case=False, regex=False, na=False)).any(axis=1)
        view = view[mask]
    sort = spec.get("sort")
    if sort is not None and sort in [str(c) for c in view.columns]:
        col = [c for c in view.columns if str(c) == sort][0]
        try:
            view = view.sort_values(col, ascending=not spec.get("desc"), kind="stable", na_position="last")
        except TypeError:
            view = view.iloc[view[col].astype(str).argsort(kind="stable")[:: -1 if spec.get("desc") else 1]]
    offset = max(0, int(spec.get("offset", 0)))
    limit = min(1000, int(spec.get("limit", 100)))
    page = view.iloc[offset : offset + limit]
    show_index = not (type(df.index).__name__ == "RangeIndex")
    return json.dumps(
        {
            "columns": [str(c) for c in df.columns],
            "dtypes": [str(t) for t in df.dtypes],
            "index": [_cell_text(i) for i in page.index] if show_index else [str(i) for i in page.index],
            "indexName": (str(df.index.name) if df.index.name is not None else "") if show_index else None,
            "rows": [[_cell_text(v) for v in row] for row in page.itertuples(index=False, name=None)],
            "total": total,
            "matching": len(view),
            "offset": offset,
            "sheets": sheets,
        }
    )


def frame_column(spec_json, column):
    """Summary of one column for the viewer's column panel."""
    spec = json.loads(spec_json)
    if spec.get("file"):
        df, _ = _file_frame(spec["file"], spec.get("sheet"))
    else:
        df = _to_pandas(_namespaces.get(spec["nb"], {})[spec["name"]])
    col = [c for c in df.columns if str(c) == column][0]
    s = df[col]
    out = {"dtype": str(s.dtype), "count": int(s.notna().sum()), "missing": int(s.isna().sum()), "unique": int(s.nunique(dropna=True))}
    try:
        import pandas as pd

        if pd.api.types.is_numeric_dtype(s) and not pd.api.types.is_bool_dtype(s):
            d = s.describe()
            out["stats"] = {k: _cell_text(float(d[k])) for k in ("mean", "std", "min", "25%", "50%", "75%", "max") if k in d}
        else:
            vc = s.astype(str).value_counts().head(8)
            out["top"] = [[_cell_text(k), int(v)] for k, v in vc.items()]
    except Exception:  # noqa: BLE001
        pass
    return json.dumps(out)


# ---------------------------------------------------------------- backups

def backup_zip():
    """The whole workspace as a .zip (without pycode's hidden history/bin folder)."""
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.comment = b"pycode backup"
        for folder, dirs, files in os.walk("/workspace"):
            dirs[:] = sorted(d for d in dirs if not (folder == "/workspace" and d == ".pycode"))
            rel_dir = os.path.relpath(folder, "/workspace")
            if rel_dir != "." and not files and not dirs:
                z.writestr(rel_dir + "/", b"")  # keep empty folders
            for f in sorted(files):
                full = os.path.join(folder, f)
                z.write(full, os.path.relpath(full, "/workspace"))
    return buf.getvalue()


def restore_zip(data):
    """Unpacks a backup into the workspace. Returns the number of files written."""
    import zipfile

    z = zipfile.ZipFile(io.BytesIO(bytes(data)))
    names = [n for n in z.namelist() if not n.startswith("__MACOSX/")]
    # A zip made by "Send to > Compressed folder" has everything under one top folder:
    # unpack its contents, not the folder itself, if that looks like a pycode backup.
    tops = {n.split("/", 1)[0] for n in names}
    strip = ""
    if z.comment != b"pycode backup" and len(tops) == 1 and all("/" in n for n in names):
        strip = next(iter(tops)) + "/"
    count = 0
    root = os.path.realpath("/workspace")
    for n in names:
        rel = n[len(strip):] if strip and n.startswith(strip) else n
        if not rel or rel.startswith(".pycode/"):
            continue
        target = os.path.realpath(os.path.join(root, rel))
        if not target.startswith(root + os.sep):
            continue  # ignore paths that point outside the workspace
        if n.endswith("/"):
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with z.open(n) as src, open(target, "wb") as dst:
            dst.write(src.read())
        count += 1
    return count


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


def rename(source, line, col, new_name, path=None, nb=None):
    """F2: renames a variable/function everywhere Jedi can find it.
    Returns JSON {path: [[start_line, start_col, end_line, end_col, text], ...]}."""
    if not new_name.isidentifier():
        return json.dumps({"error": f"'{new_name}' isn't a valid Python name."})
    try:
        refactoring = _script(source, path, nb).rename(line, col, new_name=new_name)
    except Exception as e:  # noqa: BLE001
        return json.dumps({"error": str(e)})
    out = {}
    for file_path, changed in refactoring.get_changed_files().items():
        key = str(file_path) if file_path else (path or "")
        if key and not (key.startswith(WORKSPACE) or key.startswith("/local/") or key == path):
            continue  # never edit installed libraries
        out[key] = changed.get_new_code()
    return json.dumps({"files": out})


def search(query, case=False, regex=False, roots=(WORKSPACE,)):
    """Search across files: [{path, line, col, text, cell}]. Notebooks are searched cell by cell."""
    flags = 0 if case else re.IGNORECASE
    try:
        pattern = re.compile(query if regex else re.escape(query), flags)
    except re.error as e:
        return json.dumps({"error": f"Invalid pattern: {e}"})
    results = []
    for root in roots:
        for folder, dirs, files in os.walk(root):
            dirs[:] = sorted(d for d in dirs if d not in (".pycode", "__pycache__", ".ipynb_checkpoints", ".git"))
            for f in sorted(files):
                full = os.path.join(folder, f)
                try:
                    if os.path.getsize(full) > 2_000_000:
                        continue
                    with open(full, encoding="utf-8") as fh:
                        text = fh.read()
                except (UnicodeDecodeError, OSError):
                    continue
                if f.endswith(".ipynb"):
                    try:
                        cells = json.loads(text).get("cells", [])
                    except ValueError:
                        cells = []
                    for ci, c in enumerate(cells):
                        src = c.get("source", "")
                        src = "".join(src) if isinstance(src, list) else src
                        for li, ln in enumerate(src.split("\n")):
                            m = pattern.search(ln)
                            if m:
                                results.append({"path": full, "cell": ci, "line": li + 1, "col": m.start() + 1, "len": len(m.group(0)), "text": ln[:300]})
                else:
                    for li, ln in enumerate(text.split("\n")):
                        m = pattern.search(ln)
                        if m:
                            results.append({"path": full, "cell": None, "line": li + 1, "col": m.start() + 1, "len": len(m.group(0)), "text": ln[:300]})
                if len(results) >= 2000:
                    return json.dumps({"results": results, "truncated": True})
    return json.dumps({"results": results, "truncated": False})


# ---------------------------------------------------------------- debugger
# Step-through debugging with Python's own bdb. When the code pauses, the trace
# function waits for a command from the page (the same way input() waits).

import bdb as _bdb
import reprlib as _reprlib

_repr = _reprlib.Repr()
_repr.maxstring = 80
_repr.maxother = 80
_repr.maxlist = _repr.maxtuple = _repr.maxdict = _repr.maxset = 8


def _debug_wait(state):
    sys.stdout.flush()
    sys.stderr.flush()
    if can_run_sync():
        cmd = run_sync(js.pycodeDebugPause(state))
    else:
        cmd = js.pycodeDebugPauseSync(state)
    return str(cmd) if cmd is not None and cmd is not js.undefined else "stop"


def _is_user_file(filename):
    return filename.startswith((WORKSPACE + "/", "/local/", "<cell")) or filename == "<string>"


def _frame_vars(frame):
    module_level = frame.f_locals is frame.f_globals
    out = []
    for name, v in frame.f_locals.items():
        if name.startswith("__") or name in ("display", "_pycode_pip", "_pycode_timeit"):
            continue
        if module_level and (inspect.ismodule(v) or inspect.isfunction(v) or inspect.isclass(v) or inspect.isbuiltin(v)):
            continue
        try:
            value = _repr.repr(v)
        except Exception:  # noqa: BLE001
            value = "<can't show>"
        t = type(v)
        size = ""
        try:
            if hasattr(v, "shape"):
                size = " × ".join(str(x) for x in v.shape)
            elif isinstance(v, (list, tuple, dict, set, str)):
                size = str(len(v))
        except Exception:  # noqa: BLE001
            pass
        out.append({"name": name, "type": t.__name__, "size": size, "value": value})
    return out


class _Debugger(_bdb.Bdb):
    def __init__(self, run_to_breakpoint):
        super().__init__()
        self.run_to_breakpoint = run_to_breakpoint
        self.started = False
        self.stopped = False

    def stop_here(self, frame):
        # Never stop inside libraries (pandas, the standard library…), only in the student's code.
        if not _is_user_file(frame.f_code.co_filename):
            return False
        return super().stop_here(frame)

    def user_call(self, frame, argument_list):
        pass  # the first line of the function is reported by user_line

    def user_return(self, frame, return_value):
        pass

    def user_exception(self, frame, exc_info):
        pass

    def user_line(self, frame):
        if not _is_user_file(frame.f_code.co_filename):
            return
        if not self.started:
            self.started = True
            if self.run_to_breakpoint and not self.break_here(frame):
                self.set_continue()
                return
        stack = []
        f = frame
        while f is not None:
            if _is_user_file(f.f_code.co_filename):
                name = f.f_code.co_name
                stack.append({"name": "(top level)" if name == "<module>" else name + "()", "file": f.f_code.co_filename, "line": f.f_lineno})
            f = f.f_back
        state = {
            "file": frame.f_code.co_filename,
            "line": frame.f_lineno,
            "stack": stack,
            "locals": _frame_vars(frame),
            "globals": [] if frame.f_locals is frame.f_globals else _frame_vars(type("F", (), {"f_locals": frame.f_globals, "f_globals": frame.f_globals})()),
        }
        cmd = _debug_wait(json.dumps(state, default=str))
        if cmd == "continue":
            self.set_continue()
        elif cmd == "over":
            self.set_next(frame)
        elif cmd == "into":
            self.set_step()
        elif cmd == "out":
            self.set_return(frame)
        else:
            self.stopped = True
            self.set_quit()


def _clear_breakpoints():
    # bdb keeps breakpoints in a class-wide registry; start every session clean.
    try:
        _bdb.Breakpoint.clearBreakpoints()
    except AttributeError:
        _bdb.Breakpoint.bplist = {}
        _bdb.Breakpoint.bpbynumber = [None]
        _bdb.Breakpoint.next = 1


def _make_debugger(breakpoints_json):
    breakpoints = json.loads(breakpoints_json or "{}")
    _clear_breakpoints()
    dbg = _Debugger(run_to_breakpoint=any(breakpoints.values()))
    for filename, lines in breakpoints.items():
        for line in lines:
            dbg.set_break(filename, int(line))
    return dbg


async def debug_script(path, argv, breakpoints_json):
    """Like run_script, but under the debugger. Without breakpoints it pauses on the first line."""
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
        code_obj = compile(code, path, "exec")
        dbg = _make_debugger(breakpoints_json)
        dbg.run(code_obj, ns)  # bdb swallows its own "quit" signal
        if dbg.stopped:
            print("\nDebugging stopped.")
        return 0
    except _bdb.BdbQuit:
        print("\nDebugging stopped.")
        return 0
    except SystemExit as e:
        return e.code if isinstance(e.code, int) else 0
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return 1
    finally:
        sys.settrace(None)
        sys.argv, sys.path[:] = old_argv, old_path
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()


async def debug_cell(nb, code, breakpoints_json):
    """Runs a notebook cell under the debugger, pausing on its first line (or at breakpoints)."""
    ns = _namespaces.setdefault(nb, _new_namespace(nb))
    _cell_counter[0] += 1
    filename = f"<cell {_cell_counter[0]}>"
    _register_source(filename, code)
    nb_dir = os.path.dirname(nb) or WORKSPACE
    old_cwd = os.getcwd()
    _in_cell[0] = True
    try:
        if os.path.isdir(nb_dir):
            os.chdir(nb_dir)
        bps = json.loads(breakpoints_json or "[]")
        tree = ast.parse(code, filename=filename, mode="exec")
        # Keep the last line under the debugger too: store its value, then display it.
        has_last = bool(tree.body) and isinstance(tree.body[-1], ast.Expr)
        if has_last:
            last = tree.body[-1]
            tree.body[-1] = ast.copy_location(ast.Assign(targets=[ast.Name("__pycode_last__", ast.Store())], value=last.value), last)
            ast.fix_missing_locations(tree)
        _clear_breakpoints()
        dbg = _Debugger(run_to_breakpoint=bool(bps))
        for line in bps:
            dbg.set_break(filename, int(line))
        dbg.run(compile(tree, filename, "exec"), ns)
        value = ns.pop("__pycode_last__", None)
        if dbg.stopped:
            print("Debugging stopped.")
            return True
        if has_last and value is not None:
            ns["_"] = value
            _emit("result", {"data": _mime_bundle(value)})
        return True
    except _bdb.BdbQuit:
        print("Debugging stopped.")
        return True
    except BaseException as e:  # noqa: BLE001
        _report(e)
        return False
    finally:
        sys.settrace(None)
        _in_cell[0] = False
        _show_figures()
        sys.stdout.flush()
        sys.stderr.flush()
        try:
            os.chdir(old_cwd)
        except OSError:
            pass
