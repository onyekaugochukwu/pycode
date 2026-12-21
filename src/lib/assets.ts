// Engine files (Pyodide, packages, Ruff): fetched from the hosted site, or
// unpacked from base64 inside the single-file build. Packages that weren't
// bundled are fetched from Pyodide's CDN when the computer is online.
import { files, lock, pyodideVersion, pypiFiles } from 'virtual:pycode-assets';

export { lock, pyodideVersion };

const CDN = `https://cdn.jsdelivr.net/pyodide/v${pyodideVersion}/full/`;

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const cache = new Map<string, Promise<Uint8Array>>();

export function hasAsset(name: string) {
  return name in files;
}

export function getAsset(name: string): Promise<Uint8Array> {
  if (!cache.has(name)) {
    const p = (async () => {
      const f = (files as Record<string, { gz: boolean; url?: string; load?: () => Promise<string> }>)[name];
      if (!f) {
        // A package that wasn't bundled: try the internet.
        if (!name.startsWith('pkg/')) throw new Error(`Missing file ${name}`);
        if (!navigator.onLine) throw new Error(`${name.slice(4)} isn't included offline. Connect to the internet once to download it.`);
        const file = name.slice(4);
        const fromPypi = pypiFiles.includes(file);
        let r = fromPypi ? null : await fetch(CDN + file).catch(() => null);
        if (!r?.ok && /-none-any\.whl$/.test(file)) {
          // Pure-Python wheels pycode takes from PyPI (plotly, openpyxl, seaborn…):
          // PyPI's JSON API gives the file's download address (both allow browser downloads).
          const [project, version] = file.split('-');
          const meta = await fetch(`https://pypi.org/pypi/${project}/${version}/json`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
          const url = meta?.urls?.find((u: { filename: string; url: string }) => u.filename === file)?.url;
          if (url) r = await fetch(url).catch(() => null);
        }
        if (!r?.ok) throw new Error(`Could not download ${file} (${r?.status ?? 'offline'})`);
        return new Uint8Array(await r.arrayBuffer());
      }
      let bytes: Uint8Array;
      if (f.load) bytes = fromBase64(await f.load());
      else {
        const r = await fetch(new URL(f.url!, document.baseURI));
        if (!r.ok) throw new Error(`Could not load ${name} (${r.status})`);
        bytes = new Uint8Array(await r.arrayBuffer());
      }
      return f.gz ? gunzip(bytes) : bytes;
    })();
    p.catch(() => cache.delete(name));
    cache.set(name, p);
  }
  return cache.get(name)!;
}
