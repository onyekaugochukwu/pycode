import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve } from 'node:path';

/**
 * Engine files: Pyodide's WebAssembly + standard library, the Python
 * packages from vendor/packages (see scripts/fetch-packages.mjs), and Ruff.
 *  - web build:    emitted under py/ and fetched when needed
 *  - single build: embedded as base64 so pycode.html is self-contained
 * Large binaries are gzip-compressed and unpacked in the browser.
 */
interface Manifest {
  pyodide: string;
  files: Record<string, string>;
  single: string[];
  missing: string[];
  extraLock: Record<string, unknown>;
  shaOverrides: Record<string, string>;
}

const manifest: Manifest = existsSync('vendor/packages/manifest.json')
  ? JSON.parse(readFileSync('vendor/packages/manifest.json', 'utf8'))
  : { pyodide: '', files: {}, single: [], missing: [], extraLock: {}, shaOverrides: {} };

const CORE: Record<string, { path: string; gz: boolean }> = {
  'core/pyodide.asm.wasm': { path: 'node_modules/pyodide/pyodide.asm.wasm', gz: true },
  'core/python_stdlib.zip': { path: 'node_modules/pyodide/python_stdlib.zip', gz: true },
  'ruff/ruff_wasm_bg.wasm': { path: 'node_modules/@astral-sh/ruff-wasm-web/ruff_wasm_bg.wasm', gz: true },
};

function assetList(single: boolean) {
  const out: Record<string, { path: string; gz: boolean }> = { ...CORE };
  const pkgs = single ? manifest.single : Object.keys(manifest.files);
  for (const f of pkgs) out[`pkg/${f}`] = { path: `vendor/packages/${f}`, gz: false };
  return out;
}

/** Pyodide's lock file plus our extra packages and checksum fixes. */
function lockFile() {
  const lock = JSON.parse(readFileSync('node_modules/pyodide/pyodide-lock.json', 'utf8'));
  for (const [k, sha] of Object.entries(manifest.shaOverrides)) lock.packages[k].sha256 = sha;
  Object.assign(lock.packages, manifest.extraLock);
  return lock;
}

const VIRTUAL = 'virtual:pycode-assets';
const PART = 'virtual:pycode-asset/';

function engineAssets(single: boolean): Plugin {
  const list = assetList(single);
  const cache = new Map<string, Buffer>();
  const bytes = (name: string) => {
    if (!cache.has(name)) {
      const raw = readFileSync(resolve(list[name].path));
      cache.set(name, list[name].gz ? gzipSync(raw, { level: 9 }) : raw);
    }
    return cache.get(name)!;
  };
  const urlOf = (name: string) => `py/${name}${list[name].gz ? '.gz' : ''}`;
  return {
    name: 'pycode-engine-assets',
    resolveId(id) {
      if (id === VIRTUAL || id.startsWith(PART)) return '\0' + id;
    },
    load(id) {
      if (id === '\0' + VIRTUAL) {
        const entries = Object.keys(list).map((name) => {
          const gz = list[name].gz;
          return single
            ? `${JSON.stringify(name)}: { gz: ${gz}, load: () => import(${JSON.stringify(PART + encodeURIComponent(name) + '.b64')}).then((m) => m.default) }`
            : `${JSON.stringify(name)}: { gz: ${gz}, url: ${JSON.stringify(urlOf(name))} }`;
        });
        return [
          `export const pyodideVersion = ${JSON.stringify(manifest.pyodide || JSON.parse(readFileSync('node_modules/pyodide/package.json', 'utf8')).version)};`,
          `export const lock = ${JSON.stringify(lockFile())};`,
          `export const files = {\n${entries.join(',\n')}\n};`,
          // Wheels that come from PyPI rather than Pyodide's CDN (download them from PyPI when not bundled).
          `export const pypiFiles = ${JSON.stringify(Object.values(manifest.extraLock).map((x: any) => x.file_name))};`,
        ].join('\n');
      }
      if (id.startsWith('\0' + PART)) {
        const name = decodeURIComponent(id.slice(PART.length + 1).replace(/\.b64$/, ''));
        return `export default ${JSON.stringify(bytes(name).toString('base64'))};`;
      }
    },
    generateBundle() {
      if (single) return;
      for (const name of Object.keys(list)) this.emitFile({ type: 'asset', fileName: urlOf(name), source: bytes(name) });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\//, '');
        const name = Object.keys(list).find((n) => urlOf(n) === path);
        if (!name) return next();
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(bytes(name));
      });
    },
  };
}

/**
 * Pyodide and Ruff point at their .wasm files with new URL(..., import.meta.url),
 * which makes Vite copy (or, in the single file, inline) them uncompressed.
 * pycode always hands both their bytes itself (gzipped), so drop the references.
 */
function stripWasmUrls(): Plugin {
  return {
    name: 'pycode-strip-wasm-urls',
    enforce: 'pre',
    transform(code, id) {
      if (!/pyodide\.asm\.mjs|ruff_wasm\.js/.test(id)) return null;
      const out = code
        .replace(/new URL\("pyodide\.asm\.wasm",\s*import\.meta\.url\)/g, 'new URL("data:,pycode-provides-wasm")')
        .replace(/new URL\('ruff_wasm_bg\.wasm',\s*import\.meta\.url\)/g, 'new URL("data:,pycode-provides-wasm")');
      return out === code ? null : { code: out, map: null };
    },
  };
}

export default defineConfig(({ mode }) => {
  const single = mode === 'single';
  return {
    base: './',
    plugins: [svelte(), stripWasmUrls(), engineAssets(single), ...(single ? [viteSingleFile({ removeViteModuleLoader: true })] : [])],
    // Classic workers: Chrome refuses module workers on pages opened from disk.
    worker: { format: 'iife', plugins: () => [stripWasmUrls()], rollupOptions: { output: { codeSplitting: false } } },
    build: {
      outDir: single ? 'dist-single' : 'dist',
      target: 'es2022',
      chunkSizeWarningLimit: 8000,
      assetsInlineLimit: single ? 100_000_000 : 4096,
    },
    optimizeDeps: { exclude: ['pyodide', '@astral-sh/ruff-wasm-web'] },
  };
});
