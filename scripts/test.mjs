// End-to-end tests for both builds, in real Chrome.
//   node scripts/test.mjs            (Chrome from CHROME_PATH or /usr/bin/google-chrome)
// 1. dist/pycode.html opened from disk (file://), the way students double-click it.
// 2. dist/ served over http, like GitHub Pages: service worker, isolation, offline.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';

mkdirSync('test-output', { recursive: true });
const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const manifest = JSON.parse(readFileSync('vendor/packages/manifest.json', 'utf8'));
const hasPandas = Object.values(manifest.files).some((n) => /^pandas-/.test(String(n))) || Object.keys(manifest.files).some((f) => /^pandas-/.test(f));
const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failed++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${!ok && detail ? `\n      ${String(detail).slice(0, 600).replace(/\n/g, '\n      ')}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'], protocolTimeout: 900000 });

async function newPage(errors) {
  const p = await browser.newPage();
  await p.setViewport({ width: 1400, height: 900 });
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => m.type() === 'error' && !/favicon|manifest|ERR_FILE_NOT_FOUND|net::/.test(m.text()) && errors.push(m.text()));
  return p;
}
const ready = (p) => p.waitForFunction(() => window.pycode?.app.status === 'ready' && window.pycode.terminal.shell, { timeout: 180000 });
const termText = (p) => p.evaluate(() => window.pycode.terminal.shell.text());
async function waitTerm(p, re, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const t = await termText(p);
    if (re.test(t)) return t;
    await sleep(150);
  }
  return await termText(p);
}
async function typeTerm(p, text) {
  await p.evaluate(() => {
    window.pycode.app.panelOpen = true;
    window.pycode.app.panel = 'terminal';
  });
  await sleep(100);
  await p.focus('.xterm-helper-textarea');
  await p.keyboard.type(text, { delay: 5 });
  await p.keyboard.press('Enter');
}

/* ------------------------------------------------------------------ */
console.log('\nSingle file (file://)');
{
  const errors = [];
  const p = await newPage(errors);
  const t0 = Date.now();
  await p.goto('file://' + resolve('dist/pycode.html'));
  await ready(p);
  check(`starts (${((Date.now() - t0) / 1000).toFixed(1)}s)`, true);
  await p.waitForFunction(() => window.pycode.app.tree['/workspace']?.some((f) => f.name === 'welcome.py'), { timeout: 20000 }).catch(() => {});
  const top = await p.evaluate(() => (window.pycode.app.tree['/workspace'] ?? []).map((f) => f.name));
  check('sample files are created', ['data', 'examples', 'notebooks', 'welcome.py'].every((n) => top.includes(n)), top);
  check('opens on the welcome page, no tabs', await p.evaluate(() => !!document.querySelector('.welcome') && window.pycode.app.tabs.length === 0));

  // Terminal: run a script that asks for input.
  await typeTerm(p, 'python welcome.py');
  let t = await waitTerm(p, /What is your name\?/);
  check('input() prompt appears in the terminal', /What is your name\?/.test(t), t);
  await p.keyboard.type('Ada');
  await p.keyboard.press('Enter');
  t = await waitTerm(p, /5 squared is 25/);
  check('script output after input', /Hello, Ada!/.test(t) && /5 squared is 25/.test(t), t);

  await typeTerm(p, 'ls');
  t = await waitTerm(p, /welcome\.py[\s\S]*\$ $/);
  check('ls', /notebooks/.test(t.split('$ ls').pop() ?? ''), t);
  await typeTerm(p, 'echo hello from pycode > note.txt && cat note.txt');
  t = await waitTerm(p, /cat note\.txt\s*\n.*hello from pycode/);
  check('echo > file, &&, cat', /cat note\.txt\s*\nhello from pycode/.test(t), t);
  await typeTerm(p, 'pip list');
  t = await waitTerm(p, /packages\. "ready"/);
  const listed = t.split('$ pip list').pop();
  check('pip list shows bundled packages before they are imported', /micropip\s+\S+\s+ready/.test(listed) && (!hasPandas || /pandas\s+\S+\s+ready/.test(listed)), listed);
  await typeTerm(p, 'pip list --all | grep -i sympy');
  t = await waitTerm(p, /sympy\s+\S+\s+downloads when imported/i, 20000);
  check('pip list --all includes downloadable packages', /sympy\s+\S+\s+downloads when imported/i.test(t), t.slice(-400));
  await typeTerm(p, 'python -c "import sys; print(sys.version_info[:2])"');
  t = await waitTerm(p, /\(3, \d+\)/);
  check('python -c', /\(3, \d+\)/.test(t), t);
  if (manifest.single.some((f) => /^atomicwrites-/.test(f))) {
    await typeTerm(p, 'cd examples && pytest -q');
    t = await waitTerm(p, /\d+ passed/, 120000);
    check('pytest runs the example tests', /\d+ passed/.test(t), t.slice(-800));
  } else {
    console.log('  - pytest not fully bundled here; skipping the pytest test');
    await typeTerm(p, 'cd examples');
  }
  await typeTerm(p, 'python -c "1/0"');
  t = await waitTerm(p, /ZeroDivisionError/);
  check('tracebacks show without pycode internals', /ZeroDivisionError/.test(t) && !/_pycode|pycode-kernel|pyodide/.test(t.split('1/0"').pop()), t.slice(-600));
  await typeTerm(p, 'cd ..');

  // Script editor: open, IntelliSense, lint, Run button.
  await p.evaluate(() => window.pycode.python.call('write', '/workspace/demo.py', 'import json\n\nimport os\nprint(undefined_name)\n'));
  await p.evaluate(() => window.pycode.app.refreshAll());
  await p.evaluate(() => window.pycode.app.open('/workspace/demo.py'));
  await p.waitForSelector('.view:not(.hidden) .monaco-editor', { timeout: 30000 });
  await sleep(2500);
  const problems = await p.evaluate(() => JSON.parse(JSON.stringify(window.pycode.app.problems['/workspace/demo.py'] ?? [])));
  check('Ruff finds problems (F401 unused import, F821 undefined name)', problems.some((x) => x.code === 'F821') && problems.some((x) => x.code === 'F401'), JSON.stringify(problems));
  await p.click('.view:not(.hidden) .monaco-editor .view-lines');
  await p.keyboard.down('Control');
  await p.keyboard.press('End');
  await p.keyboard.up('Control');
  await p.keyboard.type('json.du', { delay: 30 });
  let suggest = '';
  for (let i = 0; i < 60 && !/dumps/.test(suggest); i++) {
    await sleep(250);
    if (i === 20) {
      await p.keyboard.down('Control');
      await p.keyboard.press('Space');
      await p.keyboard.up('Control');
    }
    suggest = await p.evaluate(() => document.querySelector('.view:not(.hidden) .suggest-widget')?.textContent ?? '');
  }
  check('IntelliSense suggests json.dumps', /dumps/.test(suggest), suggest);
  await p.keyboard.press('Escape');
  await p.evaluate(() => window.pycode.python.call('write', '/workspace/demo.py', 'print("ran", 6 * 7)\n'));
  await p.evaluate(() => (window.pycode.app.fileChanged = (window.pycode.app.fileChanged || 0) + 1));
  await sleep(800);
  await p.click('.view:not(.hidden) .monaco-editor .view-lines');
  await p.keyboard.press('F5');
  t = await waitTerm(p, /ran 42/);
  check('F5 runs the file in the terminal', /ran 42/.test(t), t.slice(-400));

  // Notebook: run all, inline input, variables.
  const nb = {
    nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { name: 'python3', display_name: 'Python 3' } },
    cells: [
      { cell_type: 'markdown', id: 'm1', metadata: {}, source: '# Test notebook' },
      { cell_type: 'code', id: 'c1', metadata: {}, execution_count: null, outputs: [], source: 'x = 21\nx * 2' },
      { cell_type: 'code', id: 'c2', metadata: {}, execution_count: null, outputs: [], source: 'name = input("Name? ")\nprint(name.upper())' },
      { cell_type: 'code', id: 'c3', metadata: {}, execution_count: null, outputs: [], source: 'class T:\n    def _repr_html_(self):\n        return "<b class=rich>rich html</b>"\nT()' },
    ],
  };
  await p.evaluate((s) => window.pycode.python.call('write', '/workspace/test.ipynb', s), JSON.stringify(nb));
  await p.evaluate(() => window.pycode.app.refreshAll());
  await p.evaluate(() => window.pycode.app.open('/workspace/test.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .monaco-editor', { timeout: 30000 });
  await sleep(1000);
  const rendered = await p.evaluate(() => document.querySelector('.view:not(.hidden) h1')?.textContent);
  check('markdown cells render', rendered === 'Test notebook', rendered);
  const runAll = await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) button')].find((b) => /Run all/.test(b.textContent)));
  await runAll.click();
  await p.waitForSelector('.view:not(.hidden) form.input input', { timeout: 60000 }).catch(() => {});
  const inp = await p.$('.view:not(.hidden) form.input input');
  check('input() shows a box under the cell', !!inp);
  if (inp) {
    await inp.type('bob');
    await p.keyboard.press('Enter');
  }
  await p.waitForFunction(() => /rich html/.test(document.querySelector('.view:not(.hidden)')?.textContent ?? ''), { timeout: 60000 }).catch(() => {});
  const nbText = await p.evaluate(() => document.querySelector('.view:not(.hidden)').innerText);
  check('cell results: last expression shown', /\b42\b/.test(nbText), nbText.slice(0, 600));
  check('cell results: printed output after input', /BOB/.test(nbText), nbText.slice(0, 600));
  check('cell results: rich HTML output', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) b.rich')));
  const vars = await p.evaluate(() => window.pycode.python.call('variables', '/workspace/test.ipynb'));
  check('variables panel data', vars.some((v) => v.name === 'x' && /21/.test(v.value)), JSON.stringify(vars));
  await sleep(2000); // autosave
  const saved = JSON.parse(await p.evaluate(() => window.pycode.python.call('read', '/workspace/test.ipynb')));
  check('notebook saves outputs in .ipynb format', saved.cells[1].outputs?.some((o) => o.output_type === 'execute_result' && /42/.test([].concat(o.data['text/plain']).join(''))), JSON.stringify(saved.cells[1]).slice(0, 400));

  // Completions inside a notebook know the notebook's variables.
  const comp = await p.evaluate(() => window.pycode.python.call('complete', 'name.up', 1, 7, null, '/workspace/test.ipynb'));
  check('notebook completions use live variables', comp.some((c) => c.label === 'upper'), JSON.stringify(comp.slice(0, 5)));

  if (hasPandas) {
    await p.evaluate(() => window.pycode.app.open('/workspace/notebooks/01_pandas_basics.ipynb'));
    await sleep(1500);
    const run = await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) button')].find((b) => /Run all/.test(b.textContent)));
    await run.click();
    await p.waitForFunction(() => window.pycode.app.busy === false && document.querySelectorAll('.view:not(.hidden) .outputs img').length > 0, { timeout: 240000 }).catch(() => {});
    const r = await p.evaluate(() => ({
      tables: document.querySelectorAll('.view:not(.hidden) .outputs table').length,
      imgs: document.querySelectorAll('.view:not(.hidden) .outputs img').length,
      errs: [...document.querySelectorAll('.view:not(.hidden) .outputs .error')].map((e) => e.textContent.slice(0, 300)),
    }));
    check('pandas notebook: tables, a chart and no errors', r.tables > 0 && r.imgs > 0 && r.errs.length === 0, JSON.stringify(r));
    await p.screenshot({ path: 'test-output/pandas.png' });

    // The sample exercises' checks accept a correct solution (pandas and %%sql).
    const solve = async (src, dst, answers) => {
      const nbj = JSON.parse(await p.evaluate((f) => window.pycode.python.call('read', f), src));
      let k = 0;
      for (const c of nbj.cells) if (c.metadata?.pycode?.exercise) c.source = answers[k++];
      await p.evaluate((f, s) => window.pycode.python.call('write', f, s), dst, JSON.stringify(nbj));
      await p.evaluate((f) => window.pycode.app.open(f), dst);
      await p.waitForSelector('.view:not(.hidden) .cell', { timeout: 30000 });
      await sleep(1000);
      await (await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Run all/.test(b.textContent)))).click();
      await sleep(500);
      await p.waitForFunction(() => !window.pycode.app.busy && !document.querySelector('.view:not(.hidden) .spin'), { timeout: 240000 });
      const errs = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .outputs .error')].map((e) => e.textContent.slice(-300)));
      for (const b of await p.$$('.view:not(.hidden) .exbar .btn.primary')) {
        await b.click();
        await sleep(300);
        await p.waitForFunction(() => !window.pycode.app.busy && ![...document.querySelectorAll('.view:not(.hidden) .exbar .btn.primary')].some((x) => /Checking/.test(x.textContent)), { timeout: 120000 });
      }
      const results = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .result')].map((r) => (r.classList.contains('ok') ? 'ok' : r.textContent)));
      return { errs, results };
    };
    const pd = await solve('/workspace/notebooks/01_pandas_basics.ipynb', '/workspace/notebooks/solved_pandas.ipynb', [
      'payments = pd.read_csv("../data/payments.csv")\ntop_method = payments["method"].value_counts().idxmax()',
      'orders = pd.read_csv("../data/orders.csv")\nfee_by_state = orders.merge(customers[["customer_id", "state"]], on="customer_id").groupby("state")["delivery_fee"].mean()',
    ]);
    check('pandas sample exercises: solutions pass their checks', !pd.errs.length && pd.results.length === 2 && pd.results.every((r) => r === 'ok'), JSON.stringify(pd));
    const sq = await solve('/workspace/notebooks/02_sql_with_duckdb.ipynb', '/workspace/notebooks/solved_sql.ipynb', [
      "%%sql top_customers\nSELECT customer_id, COUNT(*) AS orders\nFROM '../data/orders.csv'\nGROUP BY customer_id\nORDER BY orders DESC, customer_id\nLIMIT 5",
    ]);
    check('SQL notebook: %%sql on files and DataFrames, results stored, exercise passes', !sq.errs.length && sq.results.length === 1 && sq.results[0] === 'ok', JSON.stringify(sq));
    const tables = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .outputs table').length);
    check('%%sql results show as tables', tables >= 3, String(tables));
    await p.screenshot({ path: 'test-output/sql.png' });
    const sqlHint = await p.evaluate(async () => {
      await window.pycode.python.call('runCell', '/workspace/notebooks/solved_sql.ipynb', '%%sql\nSELECT * FROM prodcts', 'cell:x');
      return '';
    });
    void sqlHint;
  } else {
    console.log('  - pandas not bundled here; skipping the pandas notebook test');
  }

  /* ---- teaching: error hints, magics, exercises, presentation mode ---- */
  await typeTerm(p, 'python -c "total = 5; print(totl)"');
  t = (await waitTerm(p, /print\(totl\)"[\s\S]*Hint:/)).split('print(totl)"').pop();
  check('terminal errors get a plain-English hint', /Hint: Python doesn't know the name totl\. Did you mean total\?/.test(t.replace(/\x1b\[[0-9;]*m/g, '')), t.slice(-400));
  const nb2 = {
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [
      { cell_type: 'code', id: 'h1', metadata: {}, execution_count: null, outputs: [], source: 'n = 3\nprint("n = " + n)' },
      { cell_type: 'code', id: 'm1', metadata: {}, execution_count: null, outputs: [], source: '%matplotlib inline\n%time y = sum(range(1000))\n%timeit sum(range(10))\n!ls\ny' },
      { cell_type: 'code', id: 'm2', metadata: {}, execution_count: null, outputs: [], source: '%%time\nz = 2 ** 10\nz' },
      { cell_type: 'code', id: 'e1', metadata: { pycode: { exercise: { check: 'assert answer == 42, "Not quite: answer should be 6 times 7"', hint: 'Multiply 6 by 7.' } } }, execution_count: null, outputs: [], source: 'answer = 41' },
      { cell_type: 'code', id: 'e2', metadata: { pycode: { exercise: { check: 'assert double(4) == 8' } } }, execution_count: null, outputs: [], source: 'def double(x):\n    return x * 2' },
      { cell_type: 'code', id: 'e3', metadata: { pycode: { exercise: { check: 'assert missing_name > 0' } } }, execution_count: null, outputs: [], source: 'x = 1' },
    ],
  };
  await p.evaluate((s) => window.pycode.python.call('write', '/workspace/teach.ipynb', s), JSON.stringify(nb2));
  await p.evaluate(() => window.pycode.app.open('/workspace/teach.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .cell', { timeout: 30000 });
  await sleep(800);
  await (await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Run all/.test(b.textContent)))).click();
  await sleep(500);
  // Run all stops at the first error (cell h1); run the rest one by one.
  await p.waitForFunction(() => !window.pycode.app.busy, { timeout: 60000 });
  const hintText = await p.evaluate(() => document.querySelector('.view:not(.hidden) .hint')?.textContent ?? '');
  check('notebook errors get a hint box under the cell', /combining text and a number/.test(hintText), hintText);
  for (const i of [1, 2]) {
    await p.evaluate((i) => document.querySelectorAll('.view:not(.hidden) .cell')[i].querySelector('.run').click(), i);
    await sleep(300);
    await p.waitForFunction(() => !window.pycode.app.busy, { timeout: 60000 });
  }
  const magic = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .cell')].slice(1, 3).map((c) => c.querySelector('.outputs')?.innerText ?? '').join('\n---\n'));
  check('magics: %matplotlib, %time, %timeit, !ls message, %%time', /Wall time/.test(magic) && /per loop/.test(magic) && /only support pip/.test(magic) && /499500/.test(magic) && /1024/.test(magic), magic);
  const checkBtn = async (i) => {
    await p.evaluate((i) => [...document.querySelectorAll('.view:not(.hidden) .cell')][i].querySelector('.exbar .btn.primary').click(), i);
    await p.waitForFunction((i) => !!document.querySelectorAll('.view:not(.hidden) .cell')[i].querySelector('.result'), { timeout: 60000 }, i).catch(() => {});
    return p.evaluate((i) => {
      const r = document.querySelectorAll('.view:not(.hidden) .cell')[i].querySelector('.result');
      return { ok: r?.classList.contains('ok'), text: r?.textContent ?? '' };
    }, i);
  };
  let r1 = await checkBtn(3);
  check('Check shows the assert message for a wrong answer', !r1.ok && /answer should be 6 times 7/.test(r1.text), JSON.stringify(r1));
  const r2 = await checkBtn(4);
  check('Check passes a correct answer', r2.ok && /Correct/.test(r2.text), JSON.stringify(r2));
  const r3 = await checkBtn(5);
  check('Check explains a missing variable', !r3.ok && /no variable called missing_name/.test(r3.text), JSON.stringify(r3));
  const prog = await p.evaluate(() => document.querySelector('.view:not(.hidden) .progress')?.textContent ?? '');
  check('exercise progress in the toolbar', /1\/3/.test(prog), prog);
  await p.evaluate(() => { const b = [...document.querySelectorAll('.view:not(.hidden) .exbar button')].find((x) => /Show hint/.test(x.textContent)); b?.click(); });
  await sleep(200);
  check('hint button reveals the hint', /Multiply 6 by 7/.test(await p.evaluate(() => document.querySelector('.view:not(.hidden) .exhint')?.textContent ?? '')));
  check('students don\'t see check code', await p.evaluate(() => !document.querySelector('.view:not(.hidden) .teacher')));
  await p.evaluate(() => (window.pycode.app.settings.teacher = true));
  await sleep(500);
  check('Teacher tools show the check code', await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .teacher').length === 3));
  await p.screenshot({ path: 'test-output/exercises.png' });
  await p.evaluate(() => (window.pycode.app.settings.teacher = false));
  await sleep(1800);
  const savedNb = JSON.parse(await p.evaluate(() => window.pycode.python.call('read', '/workspace/teach.ipynb')));
  check('passed exercises are saved in the notebook', savedNb.cells[4].metadata.pycode.exercise.passed === true && !savedNb.cells[3].metadata.pycode.exercise.passed, JSON.stringify(savedNb.cells[4].metadata));

  // Presentation mode
  await p.keyboard.down('Control'); await p.keyboard.down('Alt'); await p.keyboard.press('p'); await p.keyboard.up('Alt'); await p.keyboard.up('Control');
  await sleep(500);
  const pres = await p.evaluate(() => ({ cls: document.documentElement.classList.contains('present'), font: window.pycode.app.fontSize }));
  check('presentation mode (Ctrl+Alt+P) enlarges text', pres.cls && pres.font >= 20, JSON.stringify(pres));
  await p.screenshot({ path: 'test-output/present.png' });
  await p.keyboard.down('Control'); await p.keyboard.down('Alt'); await p.keyboard.press('p'); await p.keyboard.up('Alt'); await p.keyboard.up('Control');
  await sleep(300);

  /* ---- protecting work: history, recycle bin, backups, storage ---- */
  const hidden = await p.evaluate(() => !window.pycode.app.tree['/workspace'].some((f) => f.name === '.pycode'));
  check('Explorer hides the history/bin folder', hidden);
  await p.evaluate(async () => {
    const a = window.pycode.app;
    await a.writeFile('/workspace/hist.py', 'v = 1\n');
    await a.writeFile('/workspace/hist.py', 'v = 2\n');
  });
  let hist = await p.evaluate(() => window.pycode.python.call('history', '/workspace/hist.py'));
  check('saving keeps the previous version in the file history', hist.length === 1, JSON.stringify(hist));
  await p.evaluate(async (t) => window.pycode.app.restoreVersion('/workspace/hist.py', t), hist[0]?.time);
  const restoredText = await p.evaluate(() => window.pycode.python.call('read', '/workspace/hist.py'));
  hist = await p.evaluate(() => window.pycode.python.call('history', '/workspace/hist.py'));
  check('restoring a version brings it back and keeps the replaced one', restoredText === 'v = 1\n' && hist.length === 2, restoredText + JSON.stringify(hist));
  await p.evaluate(() => window.pycode.app.open('/workspace/hist.py'));
  await p.evaluate(() => (window.pycode.app.dialog = { kind: 'history', path: '/workspace/hist.py' }));
  await p.waitForSelector('.dialog .versions button', { timeout: 10000 }).catch(() => {});
  await sleep(1200);
  check('history dialog shows versions and a diff', await p.evaluate(() => document.querySelectorAll('.dialog .versions button').length === 2 && !!document.querySelector('.dialog .diff .monaco-diff-editor')));
  await p.screenshot({ path: 'test-output/history.png' });
  await p.evaluate(() => (window.pycode.app.dialog = null));

  await p.evaluate(() => window.pycode.app.remove('/workspace/hist.py'));
  await sleep(300);
  const gone = await p.evaluate(() => window.pycode.python.call('exists', '/workspace/hist.py'));
  const binList = await p.evaluate(() => window.pycode.python.call('trashList'));
  check('deleting moves the file to the recycle bin', !gone && binList.some((b) => b.path === '/workspace/hist.py'), JSON.stringify(binList));
  const undo = await p.evaluateHandle(() => [...document.querySelectorAll('.toast .taction')].find((b) => b.textContent === 'Undo'));
  check('a toast offers Undo', await p.evaluate((b) => !!b, undo));
  if (await p.evaluate((b) => !!b, undo)) await undo.click();
  await sleep(800);
  check('Undo puts the file back', await p.evaluate(() => window.pycode.python.call('exists', '/workspace/hist.py')));
  hist = await p.evaluate(() => window.pycode.python.call('history', '/workspace/hist.py'));
  check('history survives delete + restore', hist.length === 2, JSON.stringify(hist));

  // Backup and restore.
  const zip = await p.evaluate(async () => Array.from(await window.pycode.python.call('backup')));
  await p.evaluate((bytes) => window.pycode.python.call('write', '/tmp/b.zip', new Uint8Array(bytes)), zip);
  await typeTerm(p, 'python -c "import zipfile; n = zipfile.ZipFile(\'/tmp/b.zip\').namelist(); print(\'ZIPOK\', \'welcome.py\' in n, \'hist.py\' in n, any(x.startswith(\'.pycode\') for x in n))"');
  t = await waitTerm(p, /ZIPOK \w+ \w+ \w+/);
  check('backup .zip has the files and leaves out history/bin', /ZIPOK True True False/.test(t), t.slice(-300));
  await p.evaluate(() => window.pycode.python.call('remove', '/workspace/welcome.py'));
  await p.evaluate(async (bytes) => {
    const f = new File([new Uint8Array(bytes)], 'backup.zip');
    await window.pycode.app.restore(f, false);
  }, zip);
  check('restore (add) brings deleted files back', await p.evaluate(() => window.pycode.python.call('exists', '/workspace/welcome.py')));
  await p.evaluate(() => window.pycode.python.call('write', '/workspace/extra_after_backup.txt', 'x'));
  await p.evaluate(async (bytes) => window.pycode.app.restore(new File([new Uint8Array(bytes)], 'backup.zip'), true), zip);
  const afterReplace = await p.evaluate(async () => ({
    extra: await window.pycode.python.call('exists', '/workspace/extra_after_backup.txt'),
    welcome: await window.pycode.python.call('exists', '/workspace/welcome.py'),
    inBin: (await window.pycode.python.call('trashList')).some((b) => b.path === '/workspace/extra_after_backup.txt'),
  }));
  check('restore (replace) matches the backup and bins the rest', !afterReplace.extra && afterReplace.welcome && afterReplace.inBin, JSON.stringify(afterReplace));

  await p.evaluate(() => window.pycode.app.refreshStorage());
  await sleep(300);
  const st = await p.evaluate(() => JSON.parse(JSON.stringify(window.pycode.app.storage)));
  check('storage meter: size, history, bin, largest files', st && st.files > 5 && st.bytes > 0 && st.historyBytes > 0 && st.trashBytes > 0 && st.largest.length > 0, JSON.stringify(st));

  // Unsaved edits are saved when the tab is hidden (closing, switching apps).
  await p.evaluate(() => (window.pycode.app.settings.autoSave = false));
  await p.evaluate(() => window.pycode.app.open('/workspace/hist.py'));
  await sleep(800);
  await p.click('.view:not(.hidden) .monaco-editor .view-lines');
  await p.keyboard.down('Control');
  await p.keyboard.press('End');
  await p.keyboard.up('Control');
  await p.keyboard.type('# typed just before closing');
  await p.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await sleep(800);
  await p.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    window.pycode.app.settings.autoSave = true;
  });
  const flushed = await p.evaluate(() => window.pycode.python.call('read', '/workspace/hist.py'));
  check('unsaved edits are saved when the tab is hidden', /typed just before closing/.test(flushed), flushed);

  // Files survive a reload.
  await sleep(1500);
  await p.reload();
  await ready(p);
  const after = await p.evaluate(() => window.pycode.app.tree['/workspace'].map((f) => f.name));
  check('files persist after reload', after.includes('demo.py') && after.includes('test.ipynb') && after.includes('note.txt'), after);
  check('open tabs are restored', await p.evaluate(() => window.pycode.app.tabs.some((t) => t.path.endsWith('test.ipynb'))));
  check('no page errors', errors.length === 0, errors.join('\n'));
  await p.close();
}

/* ------------------------------------------------------------------ */
console.log('\nWeb build over http (like GitHub Pages)');
{
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.ttf': 'font/ttf' };
  const server = createServer((req, res) => {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = join('dist', path);
    if (!existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  }).listen(0);
  const url = `http://localhost:${server.address().port}/`;
  const errors = [];
  const p = await newPage(errors);
  await p.goto(url);
  // The first visit reloads once when the service worker takes over.
  await p.waitForFunction(() => crossOriginIsolated === true, { timeout: 120000 }).catch(() => {});
  await ready(p);
  check('service worker makes the page cross-origin isolated', await p.evaluate(() => crossOriginIsolated && !!navigator.serviceWorker.controller));
  check('web app manifest is linked', await p.evaluate(() => !!document.querySelector('link[rel=manifest]')));
  await typeTerm(p, 'python -c "print(sum(range(10)))"');
  let t = await waitTerm(p, /^45$/m);
  check('runs Python over http', /^45$/m.test(t), t);

  // Polars, DuckDB and pyarrow (bundled in the hosted app).
  const hasPkg = (n) => Object.keys(manifest.files).some((f) => f.toLowerCase().startsWith(n + '-'));
  if (hasPkg('polars') && hasPkg('duckdb') && hasPkg('pyarrow')) {
    const code = [
      'import polars as pl, duckdb, pyarrow as pa, pandas as pd',
      'df = pl.read_csv("data/orders.csv")',
      'print("polars", df.height, df.columns[0])',
      'print("polars-groupby", df.group_by(df.columns[1]).len().height > 0)',
      'con = duckdb.connect()',
      'print("duckdb", con.sql("select count(*) from read_csv_auto(\'data/orders.csv\')").fetchone()[0] == df.height)',
      'print("duckdb-on-polars", con.sql("select count(*) as n from df").pl()["n"][0] == df.height)',
      'def t(name, f):',
      '    try:',
      '        r = f(); print("PQ", name, "OK", r)',
      '    except BaseException as e:',
      '        print("PQ", name, "FAIL", type(e).__name__, str(e).splitlines()[0][:150] if str(e) else "")',
      't("pl-write-native", lambda: df.write_parquet("a.parquet"))',
      't("pl-roundtrip", lambda: pl.read_parquet("a.parquet").equals(df))',
      't("pl-write-pyarrow", lambda: df.write_parquet("b.parquet", use_pyarrow=True))',
      't("pl-read", lambda: pl.read_parquet("b.parquet").height)',
      't("pl-scan", lambda: pl.scan_parquet("b.parquet").select(pl.len()).collect().item())',
      't("pl-sink", lambda: df.lazy().sink_parquet("c.parquet"))',
      't("pd-read", lambda: len(pd.read_parquet("b.parquet")))',
      't("pd-write", lambda: df.to_pandas().to_parquet("d.parquet"))',
      't("duck-read", lambda: con.sql("select count(*) from \'b.parquet\'").fetchone()[0])',
      't("duck-write", lambda: con.sql("copy (select * from df) to \'e.parquet\' (format parquet)"))',
      't("pl-write-csv", lambda: df.write_csv("f.csv"))',
      't("pl-lazy-csv", lambda: pl.scan_csv("data/orders.csv").select(pl.len()).collect().item())',
      'lo = pl.scan_csv("data/orders.csv"); li = pl.scan_csv("data/order_items.csv")',
      'q = lo.filter(pl.col("order_id") > 10).join(li, on="order_id").group_by("order_id").agg(pl.len().alias("n")).sort("n", descending=True)',
      't("lazy-join-groupby", lambda: q.collect().height)',
      't("lazy-explain", lambda: "FILTER" in q.explain() or "SELECTION" in q.explain() or len(q.explain()) > 0)',
      't("lazy-streaming", lambda: q.collect(engine="streaming").height)',
      't("lazy-sink-csv", lambda: lo.sink_csv("g.csv"))',
      't("lazy-sink-ndjson", lambda: lo.sink_ndjson("g.ndjson"))',
      't("lazy-scan-ndjson", lambda: pl.scan_ndjson("g.ndjson").select(pl.len()).collect().item())',
      't("lazy-head-fetch", lambda: lo.head(5).collect().height)',
      't("lazy-from-df", lambda: df.lazy().with_columns((pl.col("order_id") * 2).alias("x")).select(pl.col("x").sum()).collect().item())',
      't("lazy-collect-all", lambda: [f.height for f in pl.collect_all([lo, li])])',
      't("lazy-sql", lambda: pl.SQLContext(orders=lo).execute("select count(*) as n from orders", eager=True)["n"][0])',
      't("lazy-schema", lambda: len(lo.collect_schema()))',
      't("lazy-scan-parquet-filter", lambda: pl.scan_parquet("b.parquet").filter(pl.col("order_id") < 100).collect().height)',
      't("lazy-profile", lambda: q.profile()[0].height)',
      't("lazy-df-join", lambda: df.lazy().join(pl.read_csv("data/order_items.csv").lazy(), on="order_id").group_by("order_id").agg(pl.len()).collect().height)',
      't("lazy-glob", lambda: pl.scan_csv("data/order*.csv").select(pl.len()).collect().item())',
      't("lazy-sink-parquet-scan", lambda: (lo.sink_parquet("h.parquet"), pl.scan_parquet("h.parquet").collect().equals(lo.collect()))[1])',
      't("lazy-streaming-flag", lambda: lo.select(pl.len()).collect(engine="streaming").item())',
      't("ipc-roundtrip", lambda: (df.write_ipc("i.arrow"), pl.read_ipc("i.arrow").equals(df), pl.scan_ipc("i.arrow").collect().height)[1:])',
      't("json-roundtrip", lambda: (df.write_json("j.json"), pl.read_json("j.json").height)[1])',
      't("ndjson-roundtrip", lambda: (df.write_ndjson("k.ndjson"), pl.read_ndjson("k.ndjson").height)[1])',
      'print("PQ done")',
    ].join('\n');
    await p.evaluate((c) => window.pycode.python.call('write', '/workspace/dfcheck.py', c), code);
    const t0 = Date.now();
    await typeTerm(p, 'python dfcheck.py');
    let out = await waitTerm(p, /PQ done|Error/, 240000);
    out = out.split('$ python dfcheck.py').pop();
    check(`Polars reads CSV and groups (${((Date.now() - t0) / 1000).toFixed(1)}s incl. loading)`, /polars \d+ /.test(out) && /polars-groupby True/.test(out), out);
    check('DuckDB queries CSV files and Polars DataFrames', /duckdb True/.test(out) && /duckdb-on-polars True/.test(out), out);
    console.log(out.split('\n').filter((l) => l.startsWith('PQ')).map((l) => '      ' + l).join('\n'));
    check('Polars Parquet: write_parquet, read_parquet, scan_parquet, sink_parquet', ['pl-write-native', 'pl-roundtrip', 'pl-write-pyarrow', 'pl-read', 'pl-scan', 'pl-sink'].every((n) => new RegExp(`PQ ${n} OK`).test(out)), out);
    const lazyNames = ['lazy-df-join', 'lazy-glob', 'lazy-sink-parquet-scan', 'lazy-streaming-flag', 'ipc-roundtrip', 'json-roundtrip', 'ndjson-roundtrip', 'lazy-join-groupby', 'lazy-explain', 'lazy-streaming', 'lazy-sink-csv', 'lazy-sink-ndjson', 'lazy-scan-ndjson', 'lazy-head-fetch', 'lazy-from-df', 'lazy-collect-all', 'lazy-sql', 'lazy-schema', 'lazy-scan-parquet-filter', 'lazy-profile'];
    const lazyFailed = lazyNames.filter((n) => !new RegExp(`PQ ${n} OK`).test(out));
    check('Polars LazyFrames: scans, joins, streaming flag, sinks, IPC/JSON/NDJSON', !lazyFailed.length, 'failed: ' + lazyFailed.join(', '));
    check('Parquet with pandas and DuckDB', ['pd-read', 'pd-write', 'duck-read', 'duck-write'].every((n) => new RegExp(`PQ ${n} OK`).test(out)), out);
    // Without "parquet" in the code, pyarrow isn't preloaded: it must load on demand (JSPI).
    await p.evaluate(() => window.pycode.python.call('write', '/workspace/lazy.py', 'import polars as pl\nfmt = "par" + "quet"\nr = getattr(pl, "read_" + fmt)("b." + fmt)\nprint("ondemand", r.height)\n'));
    await typeTerm(p, 'python lazy.py');
    const od = (await waitTerm(p, /\$ python lazy\.py[\s\S]*(ondemand \d+|Error)/, 120000)).split('$ python lazy.py').pop();
    check('pyarrow loads on demand for Polars Parquet', /ondemand 650/.test(od), od.slice(-500));
  } else {
    console.log('  - Polars/DuckDB/pyarrow not bundled here; skipping their tests');
  }

  // Ctrl+C interrupts a busy loop without restarting Python.
  await p.evaluate(() => window.pycode.python.call('runCell', '/workspace/x.ipynb', 'kept = 7', 'cell:k'));
  await typeTerm(p, 'python -c "while True: pass"');
  await sleep(1500);
  await p.keyboard.down('Control');
  await p.keyboard.press('c');
  await p.keyboard.up('Control');
  t = await waitTerm(p, /KeyboardInterrupt/, 20000);
  check('Ctrl+C stops a running program', /KeyboardInterrupt/.test(t), t.slice(-400));
  const kept = await p.evaluate(() => window.pycode.python.call('variables', '/workspace/x.ipynb'));
  check('…and keeps Python running (no restart)', kept.some((v) => v.name === 'kept'), JSON.stringify(kept));

  // Offline: wait for the precache, then reload with the network off.
  await p.evaluate(async () => {
    const keys = await caches.keys();
    const c = await caches.open(keys.find((k) => k.startsWith('pycode-')));
    for (let i = 0; i < 100 && (await c.keys()).length < 20; i++) await new Promise((r) => setTimeout(r, 300));
  });
  await p.setOfflineMode(true);
  await p.reload();
  await ready(p).catch(() => {});
  check('works offline after the first visit', await p.evaluate(() => window.pycode?.app.status === 'ready'));
  await p.setOfflineMode(false);
  const dl = await fetch(url + 'pycode.html', { method: 'HEAD' }).catch(() => null);
  check('pycode.html download is published', dl?.ok === true);

  // Updates wait for the student: publish a "new version" and check the banner.
  const swPath = join('dist', 'sw.js');
  const swOriginal = readFileSync(swPath, 'utf8');
  writeFileSync(swPath, swOriginal.replace(/const VERSION = "([^"]+)"/, 'const VERSION = "$1-next"'));
  try {
    await p.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await p.waitForSelector('.banner', { timeout: 30000 }).catch(() => {});
    const bannerText = await p.evaluate(() => document.querySelector('.banner')?.textContent ?? '');
    check('a new version shows an update banner instead of switching', /new version/i.test(bannerText), bannerText);
    const oldController = await p.evaluate(() => navigator.serviceWorker.controller?.scriptURL);
    const nav = p.waitForNavigation({ timeout: 30000 }).catch(() => null);
    await p.evaluate(() => [...document.querySelectorAll('.banner button')].find((b) => /Reload/.test(b.textContent))?.click());
    await nav;
    await ready(p);
    const v = await p.evaluate(async () => (await caches.keys()).join(','));
    check('Reload now switches to the new version', /-next/.test(v) && !!oldController, v);
  } finally {
    writeFileSync(swPath, swOriginal);
  }
  check('no page errors', errors.length === 0, errors.join('\n'));
  await p.close();
  server.close();
}

await browser.close();
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
