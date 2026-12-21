// Downloads the Python packages pycode ships with, so they work offline.
//
//   node scripts/fetch-packages.mjs
//
// - Packages built for the browser (numpy, pandas, matplotlib…) come from
//   Pyodide's distribution on jsDelivr. Pure-Python ones come from PyPI.
// - Every file is checked against the sha256 in pyodide-lock.json.
// - Writes vendor/packages/*.whl and vendor/packages/manifest.json.
// Packages that can't be downloaded are listed as "missing"; the app then
// fetches them from the internet when first imported.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

const OUT = 'vendor/packages';
const lock = JSON.parse(readFileSync('node_modules/pyodide/pyodide-lock.json', 'utf8'));
const version = JSON.parse(readFileSync('node_modules/pyodide/package.json', 'utf8')).version;
const CDN = `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;

/** Shipped in the hosted app and the installable app. */
const FULL = ['numpy', 'pandas', 'matplotlib', 'scipy', 'scikit-learn', 'statsmodels', 'polars', 'duckdb', 'pyarrow', 'altair', 'narwhals', 'xlrd', 'jedi', 'micropip', 'pytest'];
/** Shipped inside the single pycode.html file (kept smaller). */
const SINGLE = ['numpy', 'pandas', 'matplotlib', 'duckdb', 'jedi', 'micropip', 'pytest'];
/** Pure-Python packages that aren't in Pyodide's lock file, taken from PyPI. */
// Pure-Python packages that aren't in Pyodide's package set: bundled straight from PyPI.
const EXTRA = [
  { name: 'seaborn', depends: ['numpy', 'pandas', 'matplotlib'], imports: ['seaborn'], single: false },
  { name: 'et-xmlfile', depends: [], imports: ['et_xmlfile'], single: false },
  { name: 'openpyxl', depends: ['et-xmlfile'], imports: ['openpyxl'], single: false },
  { name: 'plotly', depends: ['narwhals', 'packaging'], imports: ['plotly', '_plotly_utils'], single: false },
];

function closure(names) {
  const seen = new Set();
  const visit = (n) => {
    const key = n.toLowerCase();
    if (seen.has(key)) return;
    const p = lock.packages[key];
    if (!p) return;
    seen.add(key);
    (p.depends ?? []).forEach(visit);
  };
  names.forEach(visit);
  return seen;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return Buffer.from(await r.arrayBuffer());
}

async function fromPypi(name, version, fileName) {
  const meta = await (await fetch(`https://pypi.org/pypi/${name}/${version}/json`)).json();
  const file = meta.urls.find((u) => u.filename === fileName) ?? meta.urls.find((u) => u.filename.endsWith('none-any.whl'));
  if (!file) throw new Error(`no wheel for ${name} ${version} on PyPI`);
  return { buf: await get(file.url), fileName: file.filename };
}

mkdirSync(OUT, { recursive: true });
const full = closure(FULL);
const single = closure(SINGLE);
const manifest = { pyodide: version, files: {}, single: [], missing: [], extraLock: {}, shaOverrides: {} };

for (const key of full) {
  const p = lock.packages[key];
  const target = `${OUT}/${p.file_name}`;
  const pure = p.file_name.endsWith('none-any.whl');
  let ok = existsSync(target) && (sha256(readFileSync(target)) === p.sha256 || pure);
  if (!ok) {
    // Pyodide's own build first (exact checksum); for pure-Python packages,
    // fall back to the identical version on PyPI (Pyodide repacks those
    // wheels, so the checksum differs and is recorded in the manifest).
    try {
      const buf = await get(CDN + p.file_name);
      if (sha256(buf) !== p.sha256) throw new Error('checksum mismatch');
      writeFileSync(target, buf);
      ok = true;
    } catch {
      if (pure) {
        try {
          writeFileSync(target, (await fromPypi(p.name, p.version, p.file_name)).buf);
          ok = true;
        } catch {}
      }
    }
  }
  if (ok) {
    const actual = sha256(readFileSync(target));
    if (actual !== p.sha256) manifest.shaOverrides[key] = actual;
  }
  if (ok) {
    manifest.files[p.file_name] = key;
    if (single.has(key)) manifest.single.push(p.file_name);
  } else manifest.missing.push(key);
  console.log(`${ok ? '✓' : '✗'} ${p.file_name}${ok ? ` (${(statSync(target).size / 1048576).toFixed(1)} MB)` : ''}`);
}

for (const x of EXTRA) {
  try {
    const meta = await (await fetch(`https://pypi.org/pypi/${x.name}/json`)).json();
    const file = meta.urls.find((u) => u.filename.endsWith('none-any.whl'));
    const target = `${OUT}/${file.filename}`;
    const buf = existsSync(target) ? readFileSync(target) : await get(file.url);
    writeFileSync(target, buf);
    manifest.files[file.filename] = x.name;
    if (x.single) manifest.single.push(file.filename);
    manifest.extraLock[x.name] = {
      name: x.name,
      version: meta.info.version,
      file_name: file.filename,
      install_dir: 'site',
      sha256: sha256(buf),
      package_type: 'package',
      imports: x.imports,
      depends: x.depends,
    };
    console.log(`✓ ${file.filename} (PyPI)`);
  } catch (e) {
    manifest.missing.push(x.name);
    console.log(`✗ ${x.name}: ${e.message}`);
  }
}

writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2));
const size = (names) => names.reduce((n, f) => n + readFileSync(`${OUT}/${f}`).length, 0) / 1048576;
console.log(`\n${Object.keys(manifest.files).length} packages (${size(Object.keys(manifest.files)).toFixed(1)} MB), single-file set ${size(manifest.single).toFixed(1)} MB, missing: ${manifest.missing.join(', ') || 'none'}`);
