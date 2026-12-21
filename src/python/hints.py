# Plain-English explanations for the errors beginners meet most often.
# Loaded into the same module as kernel.py; `_hint(exc)` returns a short
# explanation (Markdown) or None. It must never raise.

import builtins as _builtins
import difflib as _difflib
import os as _os
import re as _re
import sys as _sys

_COMMON_IMPORTS = {
    "pd": "import pandas as pd",
    "np": "import numpy as np",
    "plt": "import matplotlib.pyplot as plt",
    "sns": "import seaborn as sns",
    "pl": "import polars as pl",
    "duckdb": "import duckdb",
    "math": "import math",
    "random": "import random",
    "os": "import os",
    "sys": "import sys",
    "json": "import json",
    "csv": "import csv",
    "datetime": "from datetime import datetime",
    "date": "from datetime import date",
    "stats": "from scipy import stats",
    "sm": "import statsmodels.api as sm",
    "px": "import plotly.express as px",
}

# import name -> what to pip install, for packages whose names differ
_PIP_NAMES = {
    "sklearn": "scikit-learn",
    "cv2": "opencv-python",
    "PIL": "pillow",
    "bs4": "beautifulsoup4",
    "yaml": "pyyaml",
    "dateutil": "python-dateutil",
    "skimage": "scikit-image",
}

# Packages that can't run in a browser.
_NO_BROWSER = {"tensorflow", "torch", "keras", "jax", "pyspark", "psycopg2", "mysqlclient", "pyodbc", "selenium", "tkinter", "pygame", "dbt", "sqlmesh"}

_LIBRARY_DIRS = ("/lib/python", "site-packages", "<frozen", "<pycode-kernel>")


def _closest(word, options, n=1):
    options = [str(o) for o in options]
    found = _difflib.get_close_matches(str(word), options, n=n, cutoff=0.6)
    if not found:
        low = {o.lower(): o for o in options}
        found = [low[w] for w in _difflib.get_close_matches(str(word).lower(), list(low), n=n, cutoff=0.6)]
    return found


def _user_frame(exc):
    """The innermost frame that runs the student's own code (not a library's)."""
    tb = exc.__traceback__
    frame = None
    while tb is not None:
        f = tb.tb_frame.f_code.co_filename
        if not any(d in f for d in _LIBRARY_DIRS):
            frame = tb.tb_frame
        tb = tb.tb_next
    return frame


def _frame_values(frame):
    if frame is None:
        return {}
    values = dict(frame.f_globals)
    values.update(frame.f_locals)
    return values


def _columns_of(obj):
    """Column names of a pandas or Polars DataFrame, else None."""
    mod = type(obj).__module__
    if mod.startswith("pandas") and hasattr(obj, "columns"):
        return [str(c) for c in obj.columns]
    if mod.startswith("polars") and hasattr(obj, "columns") and isinstance(obj.columns, list):
        return list(obj.columns)
    return None


def _list_names(names, limit=12):
    shown = ", ".join(f"`{c}`" for c in names[:limit])
    return shown + (f" … ({len(names)} in total)" if len(names) > limit else "")


def _missing_column_hint(key, values):
    """For a KeyError/ColumnNotFound: suggest the DataFrame column the student probably meant."""
    best = None
    for name, obj in values.items():
        if name.startswith("_"):
            continue
        cols = _columns_of(obj)
        if not cols or str(key) in cols:
            continue
        match = _closest(key, cols)
        if match and best is None:
            best = (name, cols, match[0])
        elif best is None:
            best = (name, cols, None)
    if best is None:
        return None
    name, cols, match = best
    text = f"There's no column called `{key}` in `{name}`."
    if match:
        text += f" Did you mean `{match}`? Column names must match exactly, including capitals and spaces."
    text += f" Its columns are: {_list_names(cols)}."
    return text


def _hint_name_error(exc, values):
    m = _re.search(r"name '([^']+)' is not defined", str(exc))
    if not m:
        return None
    name = m.group(1)
    if name in _COMMON_IMPORTS:
        return f"Python doesn't know `{name}` yet. Add `{_COMMON_IMPORTS[name]}` at the top (and in a notebook, run that cell first)."
    if name in ("true", "false", "none", "null"):
        return f"Python writes this with a capital letter: `{name.capitalize() if name != 'null' else 'None'}`."
    names = [n for n in values if not n.startswith("_")] + dir(_builtins)
    match = _closest(name, names)
    text = f"Python doesn't know the name `{name}`."
    if match:
        return text + f" Did you mean `{match[0]}`? Names are case-sensitive."
    text += " If it's a variable, check that the line (or notebook cell) that creates it has run first. If it's text, put it in quotes: `\"" + name + "\"`."
    return text


def _hint_type_error(exc, values):
    msg = str(exc)
    if "can only concatenate str" in msg or ("unsupported operand" in msg and "'str'" in msg and ("'int'" in msg or "'float'" in msg)):
        return (
            "You're combining text and a number. Turn the number into text with `str(n)`, or use an f-string: "
            "`f\"Total: {n}\"`. If the text came from `input()`, turn it into a number first: `int(input(...))` or `float(input(...))`."
        )
    m = _re.search(r"'(\w+)' object is not callable", msg)
    if m:
        kind = m.group(1)
        shadowed = [n for n, v in values.items() if hasattr(_builtins, n) and not n.startswith("_") and v is not getattr(_builtins, n)]
        article = "an" if kind[:1].lower() in "aeiou" else "a"
        text = f"You used `( )` after something that's {article} `{kind}`, not a function."
        if shadowed:
            text += f" You've given a variable the same name as a built-in function ({_list_names(shadowed, 5)}), which hides the function. Rename the variable."
        return text
    if "'NoneType' object is not subscriptable" in msg or "'NoneType' object is not iterable" in msg:
        return "A value here is `None` (empty). Usually a function didn't `return` anything, or a method like `.sort()` or `.append()` changed a list in place and returned `None`. Don't assign its result to a variable."
    m = _re.search(r"(\w+)\(\) takes (\d+) positional arguments? but (\d+) (?:were|was) given", msg)
    if m:
        fn, want, got = m.groups()
        extra = " (one of these is `self`, for methods)" if int(want) >= 1 and int(got) == int(want) + 1 else ""
        return f"`{fn}()` expects {want} value(s) in the brackets but got {got}{extra}. Check the call against the function's definition."
    m = _re.search(r"missing (\d+) required positional argument", msg)
    if m:
        return "The function was called without all the values it needs. Hover over its name in the editor to see what it expects."
    if "string indices must be integers" in msg:
        return "You used `[ ]` with text on a string. A string's letters are numbered from 0; to read a column or key, the value needs to be a DataFrame or dictionary, not a string."
    if "unhashable type" in msg:
        return "Lists and dictionaries can't be dictionary keys or set members. Use a tuple instead of a list, e.g. `(a, b)`."
    return None


def _hint_value_error(exc, values):
    msg = str(exc)
    m = _re.search(r"invalid literal for int\(\) with base 10: '(.*)'", msg)
    if m:
        got = m.group(1)
        if _re.fullmatch(r"-?\d+\.\d*", got.strip()):
            return f"`'{got}'` has a decimal point, so `int()` can't read it. Use `float()` instead, or `int(float(x))` to drop the decimals."
        return f"`int()` can only turn text that is a whole number into a number, but it got `'{got}'`." + (" It's empty: maybe Enter was pressed without typing anything." if got == "" else "")
    if "could not convert string to float" in msg:
        return "`float()` got text that isn't a number. Check for letters, commas (write 1500 not 1,500) or an empty value."
    if "too many values to unpack" in msg or "not enough values to unpack" in msg:
        return "The number of names on the left of `=` doesn't match the number of values on the right."
    if "Length of values" in msg and "does not match length of index" in msg:
        return "The new column has a different number of values than the DataFrame has rows."
    if "truth value of a" in msg and "is ambiguous" in msg:
        return "You used `and`, `or` or `if` with a whole column. For column filters use `&` (and), `|` (or) and `~` (not), with brackets around each condition: `df[(df.a > 1) & (df.b < 5)]`."
    return None


def _hint_key_error(exc, values):
    key = exc.args[0] if exc.args else None
    if key is None:
        return None
    col = _missing_column_hint(key, values)
    if col:
        return col
    for name, obj in values.items():
        if isinstance(obj, dict) and obj and not name.startswith("_") and key not in obj:
            match = _closest(key, list(obj))
            if match:
                return f"The dictionary `{name}` has no key `{key!r}`. Did you mean `{match[0]!r}`? Use `{name}.get({key!r})` to get `None` instead of an error when a key is missing."
    return f"There's no key `{key!r}`. Keys must match exactly, including capitals and spaces."


def _hint_file_not_found(exc, values):
    path = getattr(exc, "filename", None)
    if not path:
        return None
    cwd = _os.getcwd()
    rel = _os.path.relpath(cwd, "/workspace")
    where = "your top folder" if rel == "." else f"the folder `{rel}`"
    text = f"There's no file `{path}` here. Python looks for files starting from {where}."
    folder = _os.path.dirname(_os.path.join(cwd, path)) or cwd
    try:
        names = [n for n in _os.listdir(folder) if not n.startswith(".")]
    except OSError:
        names = []
    match = _closest(_os.path.basename(path), names)
    if match:
        text += f" Did you mean `{match[0]}`?"
    else:
        # Maybe the file is in a sibling folder, like ../data/sales.csv
        base = _os.path.basename(path)
        for root, _dirs, files in _os.walk("/workspace"):
            if ".pycode" in root:
                continue
            if base in files:
                text += f" There is one in `{_os.path.relpath(_os.path.join(root, base), cwd)}`; use that path."
                break
    return text


def _hint_module_not_found(exc, values):
    name = (getattr(exc, "name", None) or "").split(".")[0]
    if not name:
        return None
    if name in _NO_BROWSER:
        return f"`{name}` can't run in a web browser, so it isn't available in pycode."
    pip = _PIP_NAMES.get(name, name)
    return f"`{name}` isn't installed. Try `pip install {pip}` in the terminal (needs internet). Some packages with compiled code can't run in the browser."


def _hint_syntax_error(exc, values):
    msg = (getattr(exc, "msg", "") or "").lower()
    if isinstance(exc, TabError):
        return "This file mixes tabs and spaces for indentation. Use 4 spaces everywhere (pycode's editor does this when you press Tab)."
    if isinstance(exc, IndentationError):
        if "expected an indented block" in msg:
            return "A line ending in `:` (like `if`, `for`, `def`) must be followed by at least one indented line. Indent it with 4 spaces, or write `pass` for now."
        if "unexpected indent" in msg:
            return "This line is indented more than it should be. Lines in the same block must start at the same column."
        if "unindent does not match" in msg:
            return "This line's indentation doesn't line up with the lines above it. Make it start at the same column as the block it belongs to."
        return "The indentation (spaces at the start of lines) doesn't match. Python uses indentation to group lines."
    if "expected ':'" in msg:
        return "Add a colon `:` at the end of the `if`/`for`/`while`/`def`/`class` line."
    if "was never closed" in msg or "unexpected eof" in msg:
        return "A bracket `(`, `[` or `{` or a quote was opened but not closed. Check the line shown and the lines before it."
    if "unterminated string" in msg:
        return "A piece of text is missing its closing quote. Make sure every `\"` or `'` has a partner."
    if "perhaps you forgot a comma" in msg:
        return "Items in a list, function call or dictionary need commas between them."
    if "cannot assign to" in msg or "maybe you meant '=='" in msg:
        return "To compare two values use `==`. A single `=` stores a value in a variable."
    if "invalid character" in msg:
        return "There's a character Python doesn't understand, often a curly quote “ ” or ‘ ’ copied from a document. Retype it as a straight quote \" or '."
    return "Python couldn't read this line. Look where the `^` points: common causes are a missing `:`, bracket or quote, or a typo in a keyword."


def _hint_attribute_error(exc, values):
    msg = str(exc)
    if "'NoneType' object has no attribute" in msg:
        return "This value is `None` (empty), so it has no methods. Usually a function didn't `return` anything, or you stored the result of a method like `.sort()` that changes things in place."
    m = _re.search(r"'(DataFrame|Series)' object has no attribute '([^']+)'", msg)
    if m:
        attr = m.group(2)
        col = _missing_column_hint(attr, values)
        if col:
            return col + " To use a column by name, write `df[\"name\"]`."
    if "'str' object has no attribute" in msg:
        return "This value is text (a string). Check you're using the variable you meant: maybe it still holds the result of `input()` or a file name."
    return None


def _hint_index_error(exc, values):
    msg = str(exc)
    if "out of range" in msg or "out of bounds" in msg:
        return "You asked for a position that doesn't exist. Positions start at 0, so a list of 5 items has positions 0 to 4. Use `len(x)` to see how many items there are."
    return None


def _hint_polars(exc, values):
    name = type(exc).__name__
    if name == "ColumnNotFoundError":
        m = _re.search(r'unable to find column "([^"]+)"', str(exc)) or _re.search(r"^\s*\"?([^\"\n:]+)\"?", str(exc))
        if m:
            return _missing_column_hint(m.group(1).strip(), values)
    if name == "CatalogException" and "Table with name" in str(exc):
        m = _re.search(r"Table with name (\S+) does not exist", str(exc))
        frames = [n for n, v in values.items() if _columns_of(v) is not None and not n.startswith("_")]
        text = f"DuckDB can't find a table called `{m.group(1) if m else '?'}`."
        if frames:
            text += f" You can query your DataFrames by their variable name: {_list_names(frames, 8)}."
        text += " To read a file, put its path in quotes: `FROM 'data/orders.csv'`."
        return text
    return None


def _hint(exc):
    try:
        values = _frame_values(_user_frame(exc))
        if not values and globals().get("_in_cell", [False])[0] and globals().get("_hint_fallback", [None])[0] is not None:
            values = dict(_hint_fallback[0])  # %%sql cells have no frame of their own
        if isinstance(exc, SyntaxError):
            return _hint_syntax_error(exc, values)
        if isinstance(exc, NameError) and not isinstance(exc, UnboundLocalError):
            return _hint_name_error(exc, values)
        if isinstance(exc, UnboundLocalError):
            return "You use this variable inside a function before giving it a value there. If you meant the variable from outside the function, pass it in as a parameter (or add `global name`)."
        if isinstance(exc, ModuleNotFoundError):
            return _hint_module_not_found(exc, values)
        if isinstance(exc, FileNotFoundError):
            return _hint_file_not_found(exc, values)
        if isinstance(exc, ZeroDivisionError):
            return "You divided by zero. Check the value you're dividing by, and handle the zero case with an `if` before dividing."
        if isinstance(exc, RecursionError):
            return "A function keeps calling itself without stopping. Make sure it has a base case that returns without calling itself again."
        if isinstance(exc, KeyboardInterrupt):
            return None
        hint = _hint_polars(exc, values)
        if hint:
            return hint
        if isinstance(exc, KeyError):
            return _hint_key_error(exc, values)
        if isinstance(exc, TypeError):
            return _hint_type_error(exc, values)
        if isinstance(exc, ValueError):
            return _hint_value_error(exc, values)
        if isinstance(exc, AttributeError):
            return _hint_attribute_error(exc, values)
        if isinstance(exc, IndexError):
            return _hint_index_error(exc, values)
    except Exception:  # noqa: BLE001 - explanations are best effort
        return None
    return None
