// The Python engine: Pyodide in a Web Worker.
//
// All Pyodide files are requested from the main thread through a fetch()
// shim ("pycode://assets/…"), because a worker started from a page opened
// from disk can't fetch files itself. The user's files live in /workspace,
// stored in IndexedDB so they survive reloads.
import './worker-env';
import { loadPyodide, type PyodideAPI } from 'pyodide';
import createPyodideModule from 'pyodide/pyodide.asm.mjs';
import kernelSource from './kernel.py?raw';
import hintsSource from './hints.py?raw';
import { createStorage } from './storage';

type Msg = { type: 'call'; id: number; method: string; args: any[] } | { type: 'asset-reply'; id: number; bytes?: Uint8Array; error?: string } | { type: 'input-reply'; id: number; text: string | null };

const post = (m: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);
const decoder = new TextDecoder();

/* ---------------- assets via the main thread ---------------- */

let nextId = 1;
const assetWaits = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: Error) => void }>();
function requestAsset(name: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    assetWaits.set(id, { resolve, reject });
    post({ type: 'asset', id, name });
  });
}

const PREFIX = 'pycode://assets/';
const realFetch = self.fetch.bind(self);
self.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(PREFIX)) {
    const bytes = await requestAsset(decodeURIComponent(url.slice(PREFIX.length)));
    const type = url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
    return new Response(bytes as BodyInit, { headers: { 'Content-Type': type } });
  }
  return realFetch(input, init);
}) as typeof fetch;

/* ---------------- output ---------------- */

let target = 'term';
let outBuf = '';
let errBuf = '';
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flushStreams() {
  if (outBuf) post({ type: 'event', event: 'stream', data: { target, name: 'stdout', text: outBuf } });
  if (errBuf) post({ type: 'event', event: 'stream', data: { target, name: 'stderr', text: errBuf } });
  outBuf = errBuf = '';
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}

function write(name: 'stdout' | 'stderr', text: string) {
  if (name === 'stdout') outBuf += text;
  else errBuf += text;
  if (outBuf.length + errBuf.length > 32_000) flushStreams();
  else if (!flushTimer) flushTimer = setTimeout(flushStreams, 30);
}

// Called from Python (kernel.py) for rich output and errors.
(self as any).pycodeEmit = (kind: string, json: string) => {
  flushStreams();
  post({ type: 'event', event: kind, data: { target, ...JSON.parse(json) } });
};

/* ---------------- debugger pauses (same channel as input()) ---------------- */

(self as any).pycodeDebugPause = (state: string) => {
  flushStreams();
  return new Promise<string | null>((resolve) => {
    const id = nextId++;
    inputWaits.set(id, resolve);
    post({ type: 'event', event: 'debug', data: { target, id, state } });
  });
};

(self as any).pycodeDebugPauseSync = (state: string) => {
  flushStreams();
  if (!stdinShared) throw new Error('The debugger needs Chrome or Edge, or the installed pycode app, in this browser.');
  Atomics.store(stdinShared, 0, 0);
  post({ type: 'event', event: 'debug', data: { target, id: -1, state } });
  Atomics.wait(stdinShared, 0, 0);
  if (Atomics.load(stdinShared, 0) === 2) return 'stop';
  const len = Atomics.load(stdinShared, 1);
  return decoder.decode(new Uint8Array(stdinShared.buffer, 8, len).slice());
};

/* ---------------- input() ---------------- */

const inputWaits = new Map<number, (text: string | null) => void>();
let stdinShared: Int32Array | null = null; // [state, length, ...utf8 bytes]

// With JSPI (Chrome, Edge), Python can wait for this promise directly.
(self as any).pycodeRequestInput = (prompt: string) => {
  flushStreams();
  return new Promise<string | null>((resolve) => {
    const id = nextId++;
    inputWaits.set(id, resolve);
    post({ type: 'event', event: 'input', data: { target, id, prompt } });
  });
};

// Without JSPI, block on shared memory (needs a cross-origin-isolated page).
(self as any).pycodeRequestInputSync = (prompt: string) => {
  flushStreams();
  if (!stdinShared) {
    throw new Error('input() needs Chrome or Edge, or the installed pycode app, in this browser.');
  }
  Atomics.store(stdinShared, 0, 0);
  post({ type: 'event', event: 'input', data: { target, id: -1, prompt } });
  Atomics.wait(stdinShared, 0, 0);
  if (Atomics.load(stdinShared, 0) === 2) return null;
  const len = Atomics.load(stdinShared, 1);
  const bytes = new Uint8Array(stdinShared.buffer, 8, len).slice();
  return decoder.decode(bytes);
};

/* ---------------- Pyodide ---------------- */

let py: PyodideAPI;
let kernel: any;
let ready: Promise<void>;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let store: ReturnType<typeof createStorage>;

function syncFs(): Promise<void> {
  return new Promise((resolve) => py.FS.syncfs(false, () => resolve()));
}

function scheduleSync() {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncFs(), 400);
}

type LockPkg = { name: string; version: string; file_name: string; package_type?: string };
let lockPackages: LockPkg[] = [];
let bundledFiles = new Set<string>();
const normName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, '-');

async function init(opts: { lock: unknown; bundled?: string[]; interrupt?: SharedArrayBuffer; stdin?: SharedArrayBuffer }) {
  lockPackages = Object.values((opts.lock as { packages: Record<string, LockPkg> }).packages).filter(
    (p) => (p.package_type ?? 'package') === 'package' && !p.name.endsWith('-tests'),
  );
  bundledFiles = new Set(opts.bundled ?? []);
  py = await loadPyodide({
    indexURL: PREFIX + 'core/',
    createPyodideModule: createPyodideModule as any,
    lockFileContents: opts.lock as any,
    packageBaseUrl: PREFIX + 'pkg/',
    stdLibURL: PREFIX + 'core/python_stdlib.zip',
    stdout: (s: string) => write('stdout', s + '\n'),
    stderr: (s: string) => write('stderr', s + '\n'),
    checkAPIVersion: true,
  } as any);
  // Unbuffered output, so prompts appear before input() waits.
  py.setStdout({ write: (b: Uint8Array) => (write('stdout', decoder.decode(b)), b.length), isatty: true } as any);
  py.setStderr({ write: (b: Uint8Array) => (write('stderr', decoder.decode(b)), b.length), isatty: true } as any);
  if (opts.interrupt) py.setInterruptBuffer(new Int32Array(opts.interrupt));
  if (opts.stdin) stdinShared = new Int32Array(opts.stdin);

  const FS = py.FS;
  FS.mkdirTree('/workspace');
  FS.mount((FS as any).filesystems.IDBFS, {}, '/workspace');
  await new Promise<void>((resolve, reject) => FS.syncfs(true, (err: unknown) => (err ? reject(err) : resolve())));
  FS.chdir('/workspace');
  store = createStorage(FS);
  try {
    store.purge();
  } catch {
    /* never block startup */
  }

  const mod = py.runPython(`
import sys, types
_m = types.ModuleType("_pycode")
_m.__file__ = "<pycode-kernel>"
sys.modules["_pycode"] = _m
_m
`);
  py.runPython(`exec(compile(${JSON.stringify(kernelSource)}, "<pycode-kernel>", "exec"), _m.__dict__)`, { globals: py.toPy({ _m: mod }) as any });
  py.runPython(`exec(compile(${JSON.stringify(hintsSource)}, "<pycode-kernel>", "exec"), _m.__dict__)`, { globals: py.toPy({ _m: mod }) as any });
  kernel = mod;
  // Lets Python load a bundled package on first import, even inside libraries. Only bundled
  // ones: libraries probe for optional packages, and that mustn't start internet downloads.
  const importMap: Record<string, string> = {};
  for (const p of lockPackages) {
    if (!bundledFiles.has(p.file_name)) continue;
    for (const name of (p as { imports?: string[] }).imports ?? []) importMap[name] ??= p.name;
  }
  kernel.set_import_map(JSON.stringify(importMap));
}

/** Loads packages a piece of code imports (pandas, numpy…) before running it. */
async function loadImports(code: string) {
  try {
    // Engines that libraries import only when needed (pandas → pyarrow for Parquet, openpyxl
    // for Excel; Polars → pyarrow): load them up front. (Python also loads them on demand,
    // but only in browsers with JSPI.)
    if (/parquet|feather|\.arrow|\bipc\b/i.test(code)) code += '\nimport pyarrow\n';
    if (/excel|\.xlsx|\.xlsm/i.test(code)) code += '\nimport openpyxl\n';
    if (/\.xls\b/i.test(code)) code += '\nimport xlrd\n';
    await py.loadPackagesFromImports(code, {
      messageCallback: (m: string) => {
        if (/^Loading|^Loaded/.test(m)) post({ type: 'event', event: 'status', data: { text: m } });
      },
      errorCallback: (m: string) => write('stderr', m + '\n'),
    } as any);
  } catch (e: any) {
    write('stderr', `Could not load packages: ${e?.message ?? e}\n`);
  }
}

async function withTarget<T>(t: string, fn: () => Promise<T>): Promise<T> {
  target = t;
  post({ type: 'event', event: 'busy', data: { busy: true, target: t } });
  try {
    return await fn();
  } finally {
    flushStreams();
    post({ type: 'event', event: 'busy', data: { busy: false, target: t } });
    scheduleSync();
  }
}

/** Python source of the files a script imports from the workspace, so their imports load too. */
function workspaceImports(code: string, dir: string, seen = new Set<string>()): string {
  let all = code;
  for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) {
    const name = (m[1] ?? m[2]).split('.')[0];
    const path = `${dir}/${name}.py`;
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      all += '\n' + workspaceImports(py.FS.readFile(path, { encoding: 'utf8' }) as string, dir, seen);
    } catch {
      /* not a workspace module */
    }
  }
  return all;
}

const call = (fn: string, ...args: unknown[]) => kernel[fn].callPromising ? kernel[fn].callPromising(...args) : kernel[fn](...args);

const handlers: Record<string, (...args: any[]) => any> = {
  async init(opts) {
    ready = init(opts);
    await ready;
    return { python: py.runPython('import sys; sys.version.split()[0]'), packages: Object.keys((py as any).loadedPackages ?? {}) };
  },

  /* ---- files ---- */
  list(dir: string) {
    const FS = py.FS;
    return FS.readdir(dir)
      .filter((n: string) => n !== '.' && n !== '..')
      .map((name: string) => {
        const st = FS.stat(`${dir}/${name}`);
        return { name, dir: FS.isDir(st.mode), size: st.size, mtime: Number(st.mtime) };
      });
  },
  read(path: string, binary = false) {
    return binary ? py.FS.readFile(path) : py.FS.readFile(path, { encoding: 'utf8' });
  },
  async write(path: string, data: string | Uint8Array, opts?: { history?: boolean; force?: boolean }) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir) py.FS.mkdirTree(dir);
    if (opts?.history) {
      try {
        store.snapshot(path, data, opts.force);
      } catch (e) {
        console.warn('pycode: snapshot failed', e);
      }
    }
    py.FS.writeFile(path, data);
    await syncFs();
  },
  async mkdir(path: string) {
    py.FS.mkdirTree(path);
    await syncFs();
  },
  async rename(from: string, to: string) {
    py.FS.rename(from, to);
    try {
      store.renameHistory(from, to);
    } catch {
      /* history is best effort */
    }
    await syncFs();
  },

  /* ---- history, recycle bin, usage, backups ---- */
  history: (path: string) => store.history(path),
  historyRead: (path: string, time: number) => store.historyRead(path, time),
  async trash(path: string) {
    const id = store.trash(path);
    await syncFs();
    return id;
  },
  trashList: () => store.trashList(),
  async trashRestore(id: string) {
    const to = store.trashRestore(id);
    await syncFs();
    return to;
  },
  async trashDelete(id?: string) {
    store.trashDelete(id);
    await syncFs();
  },
  usage: () => store.usage(),
  backup() {
    return kernel.backup_zip().toJs();
  },
  async restore(bytes: Uint8Array, replace: boolean) {
    if (replace) {
      for (const n of py.FS.readdir('/workspace')) {
        if (n === '.' || n === '..' || n === '.pycode') continue;
        store.trash(`/workspace/${n}`);
      }
    }
    const n = kernel.restore_zip(bytes);
    await syncFs();
    return n;
  },
  async remove(path: string) {
    const FS = py.FS;
    const rm = (p: string) => {
      if (FS.isDir(FS.stat(p).mode)) {
        for (const n of FS.readdir(p)) if (n !== '.' && n !== '..') rm(`${p}/${n}`);
        FS.rmdir(p);
      } else FS.unlink(p);
    };
    rm(path);
    await syncFs();
  },
  /** Writes a file without saving to browser storage (for folders on the computer, kept in memory). */
  localWrite(path: string, data: Uint8Array) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir) py.FS.mkdirTree(dir);
    py.FS.writeFile(path, data);
    return Number(py.FS.stat(path).mtime);
  },
  /** Every file and folder under `dir`, with size and modification time. */
  scan(dir: string) {
    const FS = py.FS;
    const out: { path: string; dir: boolean; size: number; mtime: number }[] = [];
    const walk = (d: string) => {
      for (const n of FS.readdir(d)) {
        if (n === '.' || n === '..') continue;
        const p = `${d}/${n}`;
        const st = FS.stat(p);
        const isDir = FS.isDir(st.mode);
        out.push({ path: p, dir: isDir, size: st.size, mtime: Number(st.mtime) });
        if (isDir) walk(p);
      }
    };
    if (FS.analyzePath(dir).exists) walk(dir);
    return out;
  },
  exists(path: string) {
    return py.FS.analyzePath(path).exists;
  },
  isDir(path: string) {
    const a = py.FS.analyzePath(path);
    return a.exists && py.FS.isDir(a.object.mode);
  },
  chdir(path: string) {
    py.FS.chdir(path);
    py.runPython(`import os; os.chdir(${JSON.stringify(path)})`);
  },
  sync: () => syncFs(),

  /* ---- running code ---- */
  async runScript(path: string, argv: string[], t = 'term') {
    return withTarget(t, async () => {
      const code = py.FS.readFile(path, { encoding: 'utf8' }) as string;
      await loadImports(workspaceImports(code, path.slice(0, path.lastIndexOf('/')) || '/workspace'));
      return await call('run_script', path, argv);
    });
  },
  async debugScript(path: string, argv: string[], breakpoints: Record<string, number[]>, t = 'term') {
    return withTarget(t, async () => {
      const code = py.FS.readFile(path, { encoding: 'utf8' }) as string;
      await loadImports(workspaceImports(code, path.slice(0, path.lastIndexOf('/')) || '/workspace'));
      return await call('debug_script', path, argv, JSON.stringify(breakpoints));
    });
  },
  async debugCell(nb: string, code: string, breakpoints: number[], t: string) {
    return withTarget(t, async () => {
      await loadImports(code);
      return await call('debug_cell', nb, code, JSON.stringify(breakpoints));
    });
  },
  async runCode(code: string, argv: string[], t = 'term') {
    return withTarget(t, async () => {
      await loadImports(code);
      return await call('run_code', code, argv);
    });
  },
  async runModule(module: string, argv: string[], t = 'term') {
    return withTarget(t, async () => {
      await loadImports(`import ${module.split('.')[0]}`);
      return await call('run_module', module, argv);
    });
  },
  async runCell(nb: string, code: string, t: string) {
    return withTarget(t, async () => {
      let imports = code;
      if (/^\s*%%sql\b/.test(code)) imports = 'import duckdb\nimport pandas\n';
      else if (/^\s*[%!]pip3?\b/m.test(code)) imports += '\nimport micropip\n';
      await loadImports(imports.replace(/^\s*[%!].*$/gm, ''));
      return await call('run_cell', nb, code);
    });
  },
  async runCheck(nb: string, code: string) {
    return withTarget(`check:${nb}`, async () => {
      await loadImports(code);
      return JSON.parse(await call('run_check', nb, code));
    });
  },
  sqlSchema: (nb: string) => JSON.parse(kernel.sql_schema(nb)),
  async framePage(spec: { file?: string; nb?: string; name?: string; [k: string]: unknown }) {
    if (spec.file) {
      const ext = spec.file.slice(spec.file.lastIndexOf('.')).toLowerCase();
      const extra = ext === '.parquet' || ext === '.feather' || ext === '.arrow' ? 'import pyarrow' : ext === '.xls' ? 'import xlrd' : /\.xls[xm]$/.test(ext) ? 'import openpyxl' : '';
      await loadImports(`import pandas\n${extra}`);
    }
    return JSON.parse(kernel.frame_page(JSON.stringify(spec)));
  },
  frameColumn: (spec: object, column: string) => JSON.parse(kernel.frame_column(JSON.stringify(spec), column)),
  async plotlyJs() {
    await loadImports('import plotly');
    return py.FS.readFile(py.runPython('import plotly, os; os.path.join(os.path.dirname(plotly.__file__), "package_data", "plotly.min.js")'), { encoding: 'utf8' });
  },
  restartNotebook(nb: string) {
    kernel.restart(nb);
  },
  variables(nb: string) {
    return JSON.parse(kernel.variables(nb));
  },
  replStart() {
    return kernel.repl_start();
  },
  async replPush(line: string) {
    return withTarget('term', async () => {
      await loadImports(line);
      return await call('repl_push', line);
    });
  },
  async pip(args: string[]) {
    return withTarget('term', async () => {
      const [cmd, ...rest] = args;
      if (cmd === 'list') {
        const all = rest.includes('--all') || rest.includes('-a');
        const loaded = new Map<string, [string, string]>();
        for (const [n, v] of py.runPython('import importlib.metadata as m; sorted((d.metadata["Name"], d.version) for d in m.distributions())').toJs() as [string, string][])
          loaded.set(normName(n), [n, v]);
        const rows = new Map<string, { name: string; version: string; status: string }>();
        for (const p of lockPackages) {
          const offline = bundledFiles.has(p.file_name);
          if (!offline && !all) continue;
          rows.set(normName(p.name), { name: p.name, version: p.version, status: offline ? 'ready' : 'downloads when imported' });
        }
        for (const [key, [name, version]] of loaded) {
          const known = rows.get(key) ?? lockPackages.find((p) => normName(p.name) === key);
          rows.set(key, { name, version, status: known ? 'loaded' : 'installed with pip' });
        }
        const list = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
        const w = Math.max(22, ...list.map((r) => r.name.length));
        const vw = Math.max(10, ...list.map((r) => r.version.length));
        const line = (a: string, b: string, c: string) => `${a.padEnd(w)} ${b.padEnd(vw)} ${c}`;
        write('stdout', [line('Package', 'Version', 'Status'), line('-'.repeat(w), '-'.repeat(vw), '-'.repeat(24)), ...list.map((r) => line(r.name, r.version, r.status))].join('\n') + '\n');
        write('stdout', `\n${list.length} packages. "ready" packages load the first time you import them (no internet needed).\n`);
        if (!all) write('stdout', 'Run "pip list --all" to also see packages that download from the internet when imported.\n');
        return 0;
      }
      if (cmd !== 'install' || !rest.length) {
        write('stderr', 'Usage: pip install <package> …   or   pip list\n');
        return 1;
      }
      const names = rest.filter((a) => !a.startsWith('-'));
      try {
        await py.loadPackage('micropip');
        const micropip = py.pyimport('micropip');
        write('stdout', `Installing ${names.join(', ')}…\n`);
        await (micropip.install.callPromising ? micropip.install.callPromising(names) : micropip.install(names));
        write('stdout', `Successfully installed ${names.join(', ')}\n`);
        return 0;
      } catch (e: any) {
        const msg = String(e?.message ?? e).split('\n').filter(Boolean).pop() ?? String(e);
        write('stderr', `ERROR: ${msg}\n`);
        if (/pure Python 3 wheel|Can't find a pure Python/i.test(String(e?.message))) {
          write('stderr', 'This package contains compiled code that has not been built for the browser, so it can\'t be installed here.\n');
        } else if (!navigator.onLine || /fetch|network/i.test(String(e?.message))) {
          write('stderr', 'pip needs an internet connection to download packages.\n');
        }
        return 1;
      }
    });
  },
  async loadPackages(names: string[]) {
    await py.loadPackage(names);
  },

  /* ---- IntelliSense ---- */
  complete: (src: string, line: number, col: number, path?: string, nb?: string) => JSON.parse(kernel.complete(src, line, col, path ?? null, nb ?? null)),
  completionDoc: (i: number) => JSON.parse(kernel.completion_doc(i)),
  hover: (src: string, line: number, col: number, path?: string, nb?: string) => JSON.parse(kernel.hover(src, line, col, path ?? null, nb ?? null)),
  signatures: (src: string, line: number, col: number, path?: string, nb?: string) => JSON.parse(kernel.signatures(src, line, col, path ?? null, nb ?? null)),
  definition: (src: string, line: number, col: number, path?: string, nb?: string) => JSON.parse(kernel.definition(src, line, col, path ?? null, nb ?? null)),
  renameSymbol: (src: string, line: number, col: number, name: string, path?: string, nb?: string) => JSON.parse(kernel.rename(src, line, col, name, path ?? null, nb ?? null)),
  search: (q: string, c: boolean, r: boolean, roots: string[]) => JSON.parse(kernel.search(q, c, r, py.toPy(roots))),
  async ensureJedi() {
    await py.loadPackage('jedi', { messageCallback: () => {}, errorCallback: (m: string) => console.warn(m) });
  },
};

/** Pyodide's file-system errors are plain objects with an errno; make them readable. */
function describeError(err: any): string {
  if (err?.message) return String(err.message);
  if (typeof err?.errno === 'number') {
    const names: Record<number, string> = { 44: 'File or folder not found', 20: 'Already exists', 54: 'Not a folder', 31: 'Is a folder', 55: 'Folder is not empty', 2: 'Permission denied' };
    return names[err.errno] ?? `File system error (errno ${err.errno})`;
  }
  return String(err);
}

self.onmessage = async (e: MessageEvent<Msg>) => {
  const m = e.data;
  if (m.type === 'asset-reply') {
    const w = assetWaits.get(m.id);
    assetWaits.delete(m.id);
    if (m.error) w?.reject(new Error(m.error));
    else w?.resolve(m.bytes!);
    return;
  }
  if (m.type === 'input-reply') {
    const w = inputWaits.get(m.id);
    inputWaits.delete(m.id);
    w?.(m.text);
    return;
  }
  if (m.type !== 'call') return;
  try {
    if (m.method !== 'init') await ready;
    let value = await handlers[m.method](...m.args);
    if (value && typeof value === 'object' && typeof value.toJs === 'function') value = value.toJs();
    post({ type: 'result', id: m.id, value }, value instanceof Uint8Array ? [value.buffer] : []);
  } catch (err: any) {
    flushStreams();
    post({ type: 'result', id: m.id, error: describeError(err) });
  }
};
