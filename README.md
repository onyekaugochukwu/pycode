# pycode

Python for data science in the browser, with an editor that feels like VS Code. Students can write notebooks and `.py` scripts and use a small terminal. There's nothing to install, and it works offline.

- **Scripts:** a Monaco editor (the editor inside VS Code) with IntelliSense from Jedi (completions, hover help, signatures, go to definition), and linting and formatting from Ruff. Press **F5** to run the file in the terminal; `input()` works.
- **Notebooks:** `.ipynb` files with code and Markdown cells, tables, charts and rich output, a Variables panel, and inline `input()`. Files are standard Jupyter format, so they open in Jupyter, VS Code and Colab.
- **Terminal:** `python file.py args`, `python` (REPL), `python -m`, `pip install`, `pip list`, `pytest`, `ls`, `cd`, `cat`, `head`, `tail`, `grep`, `wc`, `mkdir`, `rm`, `cp`, `mv`, `echo`, pipes (`|`), `&&` and `>` / `>>` redirection. Type `help` in the terminal for the full list.
- **Packages:** numpy, pandas, Polars, DuckDB, pyarrow, matplotlib, seaborn, Plotly, Altair, scipy, scikit-learn, statsmodels, openpyxl and pytest are bundled and work offline. Other pure-Python packages can be added with `pip install` while online.
- **Files** are kept in the browser (IndexedDB) on the student's computer. Students can upload files (or drag and drop them) and download them from the Explorer.
- **Protecting work:** every file keeps up to 20 earlier versions (File history, with a diff view), deleted files go to a recycle bin for 30 days, and **Back up** downloads everything as one .zip that can be restored later or on another computer. pycode reminds students to back up, warns in private/Incognito windows, and asks the browser not to clear its storage.
- **Folders on the computer** (Chrome/Edge): *Open folder…* works directly on a real folder; every change is saved there.
- **Teaching:** plain-English hints under common errors, exercise cells with a **Check** button (hidden `assert` checks you write with *Teacher tools* on), `%%sql` cells on DuckDB, `%pip`/`%time`/`%timeit`, and presentation mode (Ctrl+Alt+P) for projecting.
- **Data:** a table viewer (sort, search, column summaries) for CSV, Parquet, Excel and DataFrames from the Variables panel; interactive Plotly and Altair charts.
- **Editor:** Ctrl+P quick open, Ctrl+Shift+F search, Outline, split editor, Markdown preview, F2 rename, Ruff quick fixes (Ctrl+.), Jupyter keyboard shortcuts in notebooks, export to HTML/.py.
- **Debugger:** breakpoints (F9), step over/into/out (F10/F11/Shift+F11), variables and call stack, for scripts (**Debug** button or `debug file.py`) and notebook cells (the bug icon by a cell).

Python runs on [Pyodide](https://pyodide.org) (CPython compiled to WebAssembly), in a background worker so the page stays responsive.

## Runner mode (PairPal)

Opened as `…/pycode/?pair=runner` inside another page, pycode shows no window. It runs Python that the page sends with `postMessage` and sends every output back: printed text, tables, plots, errors with their hints, `input()` questions and `done` when it has finished. [Accord](https://github.com/onyekaugochukwu/accord)'s PairPal uses this mode to run a shared session in the host's browser. arr (R) and dbify (SQL) use the same messages; `src/pair/runner.ts` describes them. Runner files go in `/workspace/pair`, apart from the student's own files. In a frame, `input()` works in Chrome and Edge; Stop restarts Python, because frames can't be cross-origin isolated.

## Ways to open it

1. **Install from GitHub Pages (recommended).** Open the site in Chrome or Edge and click the install icon in the address bar. pycode then opens from the Start menu or desktop like a normal app, and works offline.
2. **One file.** Download `pycode.html` (linked from the Settings & help panel and attached to each CI run). Double-click it to open it in Chrome or Edge, with or without internet. The single file bundles numpy, pandas, matplotlib and pytest. The others download the first time they're imported, if you're online.

Files are stored per browser *and* per address. The installed app and the single file each have their own separate files.

## Develop

```bash
npm install
npm run fetch-packages   # downloads the bundled Python wheels into vendor/ (needs internet)
npm run dev
npm run check            # type-check
npm run build            # dist/ (web + service worker) and dist/pycode.html (single file)
npm test                 # end-to-end tests in Chrome for both builds
```

`fetch-packages` gets wheels from the Pyodide CDN, and falls back to PyPI for pure-Python packages.

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`. It downloads the packages, type-checks, builds, runs the browser tests and publishes `dist/` to GitHub Pages. To turn it on once, go to the repository's **Settings → Pages** and set **Source** to **GitHub Actions**.

## How it fits together

| Part | Where |
| --- | --- |
| Python worker (Pyodide, file system, input, interrupts) | `src/python/worker.ts`, `src/python/kernel.py` |
| Main-thread client | `src/python/client.ts` |
| Editor, IntelliSense, Ruff | `src/editor/` |
| Terminal shell | `src/terminal/shell.ts` |
| Notebook | `src/components/Notebook.svelte`, `Output.svelte` |
| Asset bundling (gzip, single-file embedding) | `vite.config.ts`, `src/lib/assets.ts` |
| Service worker and PWA manifest | `scripts/after-build.mjs` |

On the hosted site, the service worker adds cross-origin isolation headers. That lets **Ctrl+C** stop a running program without restarting Python. When a page is opened from disk, Ctrl+C restarts Python instead. Notebook variables are lost; files are not.

## License

MIT
