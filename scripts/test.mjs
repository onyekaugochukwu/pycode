// End-to-end tests for both builds, in real Chrome.
//   node scripts/test.mjs            (Chrome from CHROME_PATH or /usr/bin/google-chrome)
// 1. dist/pycode.html opened from disk (file://), the way students double-click it.
// 2. dist/ served over http, like GitHub Pages: service worker, isolation, offline.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import * as PARENT_HTTP from 'node:http';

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

  /* ---- data: table viewer, interactive charts ---- */
  await p.evaluate(() => window.pycode.app.open('/workspace/data/customers.csv'));
  await p.waitForSelector('.view:not(.hidden) .viewer tbody tr', { timeout: 20000 }).catch(() => {});
  const csvInfo = await p.evaluate(() => ({
    rows: document.querySelectorAll('.view:not(.hidden) .viewer tbody tr').length,
    shape: document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '',
  }));
  check('CSV opens in the table viewer (100 rows per page)', csvInfo.rows === 100 && /rows × 8 columns/.test(csvInfo.shape), JSON.stringify(csvInfo));
  await p.type('.view:not(.hidden) .viewer .search', 'Lagos');
  await sleep(700);
  const matching = await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '');
  const allLagos = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .viewer tbody tr')].every((tr) => /Lagos/i.test(tr.textContent)));
  check('table search filters rows', /matching/.test(matching) && allLagos, matching);
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .viewer th .col')].find((b) => /customer_id/.test(b.textContent)).click());
  await sleep(300);
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .viewer th .col')].find((b) => /customer_id/.test(b.textContent)).click());
  await sleep(500);
  const ids = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .viewer tbody tr')].slice(0, 3).map((tr) => Number(tr.children[1].textContent)));
  check('clicking a column header sorts (descending on 2nd click)', ids.length === 3 && ids[0] > ids[1] && ids[1] > ids[2], JSON.stringify(ids));
  await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer th .infobtn').click());
  await p.waitForSelector('.view:not(.hidden) .colinfo dl', { timeout: 10000 }).catch(() => {});
  check('column summary panel', await p.evaluate(() => /Missing/.test(document.querySelector('.view:not(.hidden) .colinfo')?.textContent ?? '')));
  await p.screenshot({ path: 'test-output/viewer.png' });


  /* ---- editor and notebook extras ---- */
  const key = async (combo) => {
    const parts = combo.split('+');
    const last = parts.pop();
    for (const m of parts) await p.keyboard.down(m);
    await p.keyboard.press(last);
    for (const m of parts.reverse()) await p.keyboard.up(m);
  };
  await key('Control+p');
  await p.waitForSelector('.qo input', { timeout: 5000 }).catch(() => {});
  await sleep(400);
  await p.keyboard.type('welc');
  await sleep(300);
  await p.keyboard.press('Enter');
  await sleep(500);
  check('Ctrl+P quick open finds and opens a file', await p.evaluate(() => window.pycode.app.active === '/workspace/welcome.py'));

  await key('Control+Shift+F');
  await sleep(400);
  await p.keyboard.type('squared');
  await p.waitForSelector('.search .hit', { timeout: 10000 }).catch(() => {});
  const hits = await p.evaluate(() => [...document.querySelectorAll('.search .file .fname')].map((e) => e.textContent));
  check('Ctrl+Shift+F searches all files', hits.includes('welcome.py'), JSON.stringify(hits));
  await p.evaluate(() => { const i = document.querySelector('.search input'); i.value = 'Test notebook'; i.dispatchEvent(new Event('input')); });
  await sleep(900);
  const nbHit = await p.evaluate(() => document.querySelector('.search .hit .cell')?.textContent ?? '');
  check('search looks inside notebook cells', /cell 1/.test(nbHit), nbHit);

  await p.evaluate(() => window.pycode.app.open('/workspace/examples/stats.py'));
  await sleep(800);
  await p.evaluate(() => { window.pycode.app.side = 'outline'; window.pycode.app.sideOpen = true; });
  await sleep(500);
  const outline = await p.evaluate(() => [...document.querySelectorAll('.outline .list button')].map((b) => b.textContent.trim()));
  check('Outline lists functions of a Python file', outline.includes('mean()') && outline.includes('median()'), JSON.stringify(outline));
  await p.evaluate(() => { window.pycode.app.side = 'explorer'; });

  await key('Control+\\');
  await sleep(1200);
  check('Ctrl+\\ opens a second editor side by side', await p.evaluate(() => !!document.querySelector('.secondary .monaco-editor') && window.pycode.app.split === '/workspace/examples/stats.py'));
  await p.screenshot({ path: 'test-output/split.png' });
  await p.evaluate(() => document.querySelector('.secondary .sphead .tab-x').click());
  await sleep(300);

  await p.evaluate(() => window.pycode.python.call('write', '/workspace/README.md', '# Course notes\n\nSome **bold** text.\n'));
  await p.evaluate(() => window.pycode.app.open('/workspace/README.md'));
  await sleep(900);
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Preview/.test(b.textContent)).click());
  await sleep(300);
  check('Markdown preview', await p.evaluate(() => document.querySelector('.view:not(.hidden) .preview h1')?.textContent === 'Course notes'));

  await p.evaluate(() => window.pycode.python.call('write', '/workspace/ren.py', 'import os\ntotal = 1\nprint(total + total)\n'));
  await p.evaluate(() => window.pycode.app.open('/workspace/ren.py'));
  await sleep(1500);
  const lineEl = async (n) => (await p.$$('.view:not(.hidden) .monaco-editor .view-line'))[n];
  await (await lineEl(1)).click();
  await p.keyboard.press('Home');
  for (let attempt = 0; attempt < 3; attempt++) {
    await p.keyboard.press('F2');
    const ok = await p.waitForFunction(() => document.activeElement?.classList.contains('rename-input'), { timeout: 5000 }).then(() => true).catch(() => false);
    if (ok) break;
    await p.screenshot({ path: `test-output/rename-${attempt}.png` });
    await (await lineEl(1)).click();
    await p.keyboard.press('Home');
  }
  await key('Control+a');
  await p.keyboard.type('grand_total');
  await p.keyboard.press('Enter');
  await sleep(2000);
  const renamed = await p.evaluate(() => document.querySelector('.view:not(.hidden) .monaco-editor .view-lines').innerText.replace(/\u00a0/g, ' '));
  check('F2 renames a variable everywhere (Jedi)', /grand_total = 1/.test(renamed) && /print\(grand_total \+ grand_total\)/.test(renamed), renamed);
  await (await lineEl(0)).click();
  await p.keyboard.press('Home');
  await key('Control+.');
  await p.waitForSelector('.action-widget', { timeout: 10000 }).catch(() => {});
  const actions = await p.evaluate(() => document.querySelector('.action-widget')?.innerText ?? '');
  check('Ctrl+. offers Ruff quick fixes', /unused import|Remove/i.test(actions), actions);
  await p.keyboard.press('Enter');
  await sleep(700);
  const fixed = await p.evaluate(() => document.querySelector('.view:not(.hidden) .monaco-editor .view-lines').innerText);
  check('applying the quick fix removes the unused import', !/import os/.test(fixed), fixed);

  // Notebook command mode, timings, collapsing, export.
  await p.evaluate(() => window.pycode.app.open('/workspace/test.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .cell', { timeout: 20000 });
  await sleep(800);
  const count0 = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell').length);
  await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell.code')[0].querySelector('.monaco-editor .view-lines').click?.());
  await (await p.$$('.view:not(.hidden) .cell.code .monaco-editor .view-lines'))[0].click();
  await sleep(200);
  await p.keyboard.press('Escape');
  await sleep(200);
  await p.keyboard.press('b');
  await sleep(300);
  const count1 = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell').length);
  await p.keyboard.press('d');
  await p.keyboard.press('d');
  await sleep(300);
  const count2 = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell').length);
  await p.keyboard.press('z');
  await sleep(300);
  const count3 = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell').length);
  await p.keyboard.press('d');
  await p.keyboard.press('d');
  await sleep(300);
  check('command mode: Esc, B adds a cell, DD deletes, Z undoes', count1 === count0 + 1 && count2 === count0 && count3 === count0 + 1, [count0, count1, count2, count3].join(','));
  // Shortcuts act on the focused editor, even with many editors open.
  await p.evaluate(async () => {
    await window.pycode.python.call('write', '/workspace/first.py', 'print("FIRST file ran")\n');
    await window.pycode.python.call('write', '/workspace/second.py', 'print("SECOND file ran")\n');
  });
  await p.evaluate(() => window.pycode.app.open('/workspace/first.py'));
  await sleep(800);
  await p.evaluate(() => window.pycode.app.open('/workspace/second.py'));
  await sleep(800);
  await p.evaluate(() => window.pycode.app.open('/workspace/first.py'));
  await sleep(500);
  await (await p.$$('.view:not(.hidden) .monaco-editor .view-lines'))[0].click();
  await p.keyboard.press('F5');
  t = (await waitTerm(p, /python first\.py[\s\S]*ran|python second\.py[\s\S]*ran/)).split('$ ').slice(-2).join('$ ');
  check('F5 runs the file you are editing (not the last one opened)', /FIRST file ran/.test(t) && !/SECOND/.test(t), t);
  await p.evaluate(() => window.pycode.app.open('/workspace/test.ipynb'));
  await sleep(600);
  const cntBefore = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell.code')[0].querySelector('.count').textContent);
  await (await p.$$('.view:not(.hidden) .cell.code .monaco-editor .view-lines'))[0].click();
  await key('Control+Enter');
  await sleep(300);
  await p.waitForFunction(() => !window.pycode.app.busy, { timeout: 30000 });
  await sleep(300);
  const cntAfter = await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell.code')[0].querySelector('.count').textContent);
  check('Ctrl+Enter runs the focused notebook cell', cntBefore !== cntAfter && /\[\d+\]/.test(cntAfter), cntBefore + ' -> ' + cntAfter);
  await p.evaluate(() => document.querySelectorAll('.view:not(.hidden) .cell.code')[0].querySelector('.run').click());
  await sleep(300);
  await p.waitForFunction(() => !window.pycode.app.busy, { timeout: 30000 });
  await sleep(300);
  check('cells show how long they took', await p.evaluate(() => /\d+ ms|s$/.test(document.querySelector('.view:not(.hidden) .cell .time')?.textContent ?? '')));
  await p.evaluate(() => document.querySelector('.view:not(.hidden) .otoggle').click());
  await sleep(300);
  check('outputs can be collapsed', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .hidden-out')));
  await p.evaluate(() => document.querySelector('.view:not(.hidden) .hidden-out').click());
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Export/.test(b.textContent)).click());
  await sleep(200);
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .menu button')].find((b) => /Python script/.test(b.textContent)).click());
  await sleep(1200);
  const exported = await p.evaluate(() => window.pycode.python.call('read', '/workspace/test.py').catch(() => ''));
  check('export a notebook as a .py script with # %% cells', /# %% \[markdown\]\n# # Test notebook/.test(exported) && /# %%\nx = 21/.test(exported), exported.slice(0, 300));

  /* ---- debugger ---- */
  await p.evaluate(() => window.pycode.python.call('write', '/workspace/dbg.py', 'def double(x):\n    y = x * 2\n    return y\n\ntotal = 0\nfor i in range(3):\n    total += double(i)\nprint("total", total)\n'));
  await p.evaluate(() => window.pycode.app.open('/workspace/dbg.py'));
  await sleep(1200);
  await p.evaluate(() => window.pycode.app.toggleBreakpoint('/workspace/dbg.py', 3));
  await sleep(200);
  check('breakpoints show as red dots in the margin', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .pc-breakpoint')));
  await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Debug/.test(b.textContent)).click());
  await p.waitForFunction(() => window.pycode.app.debug?.line === 3, { timeout: 60000 }).catch(() => {});
  let dbgState = await p.evaluate(() => JSON.parse(JSON.stringify(window.pycode.app.debug)));
  check('Debug runs to the breakpoint and pauses', dbgState?.line === 3 && dbgState.locals.some((v) => v.name === 'x' && v.value === '0'), JSON.stringify(dbgState));
  check('paused line is highlighted; side bar shows variables and call stack', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .pc-debug-line') && window.pycode.app.side === 'debug' && /double\(\)/.test(document.querySelector('.side .stack')?.textContent ?? '')));
  await p.screenshot({ path: 'test-output/debugger.png' });
  await p.keyboard.press('F5');
  await p.waitForFunction(() => window.pycode.app.debug?.locals?.some((v) => v.name === 'x' && v.value === '1'), { timeout: 30000 }).catch(() => {});
  check('F5 continues to the next breakpoint hit', await p.evaluate(() => window.pycode.app.debug?.locals?.some((v) => v.name === 'x' && v.value === '1')));
  check('changed values are highlighted', await p.evaluate(() => document.querySelectorAll('.side tr.changed').length > 0));
  await p.keyboard.down('Shift'); await p.keyboard.press('F5'); await p.keyboard.up('Shift');
  t = await waitTerm(p, /Debugging stopped/, 30000);
  await p.waitForFunction(() => !window.pycode.app.debugging, { timeout: 30000 }).catch(() => {});
  check('Shift+F5 stops debugging and restores the side bar', /Debugging stopped/.test(t) && (await p.evaluate(() => !window.pycode.app.debugging && window.pycode.app.side !== 'debug')), t.slice(-200));

  await p.evaluate(() => window.pycode.app.toggleBreakpoint('/workspace/dbg.py', 3));
  await typeTerm(p, 'python -m pdb dbg.py');
  await p.waitForFunction(() => window.pycode.app.debug?.line === 1, { timeout: 60000 }).catch(() => {});
  check('without breakpoints, debugging pauses on the first line', await p.evaluate(() => window.pycode.app.debug?.line === 1));
  const step = async (k, shift = false) => {
    const before = await p.evaluate(() => window.pycode.app.debug?.line + ':' + window.pycode.app.debug?.stack.length);
    if (shift) await p.keyboard.down('Shift');
    await p.keyboard.press(k);
    if (shift) await p.keyboard.up('Shift');
    await p.waitForFunction((b) => window.pycode.app.debug && window.pycode.app.debug.line + ':' + window.pycode.app.debug.stack.length !== b, { timeout: 20000 }, before).catch(() => {});
    return p.evaluate(() => ({ line: window.pycode.app.debug?.line, fn: window.pycode.app.debug?.stack[0]?.name }));
  };
  const s1 = await step('F10');
  const s2 = await step('F10');
  const s3 = await step('F10');
  const s4 = await step('F11');
  const s5 = await step('F10');
  const s6 = await step('F11', true);
  check('F10 steps over, F11 steps into, Shift+F11 steps out', s1.line === 5 && s2.line === 6 && s3.line === 7 && s4.fn === 'double()' && s4.line === 2 && s5.line === 3 && s6.fn === '(top level)', JSON.stringify([s1, s2, s3, s4, s5, s6]));
  await p.keyboard.press('F5');
  t = await waitTerm(p, /total 6/, 30000);
  check('continuing runs the program to the end', /total 6/.test(t), t.slice(-200));
  await p.waitForFunction(() => !window.pycode.app.debugging, { timeout: 20000 }).catch(() => {});

  const dnb = { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: 'code', id: 'g1', metadata: {}, execution_count: null, outputs: [], source: 'a = 5\nb = a * 3\nprint("b is", b)' }] };
  await p.evaluate((s) => window.pycode.python.call('write', '/workspace/dbgnb.ipynb', s), JSON.stringify(dnb));
  await p.evaluate(() => window.pycode.app.open('/workspace/dbgnb.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .cell .dbg', { timeout: 30000 });
  await sleep(400);
  await p.evaluate(() => document.querySelector('.view:not(.hidden) .cell .dbg').click());
  await p.waitForFunction(() => window.pycode.app.debug?.line === 1, { timeout: 60000 }).catch(() => {});
  const n1 = await step('F10');
  const n2 = await step('F10');
  check('Debug cell steps through a notebook cell', n1.line === 2 && n2.line === 3 && (await p.evaluate(() => window.pycode.app.debug?.locals.some((v) => v.name === 'b' && v.value === '15'))), JSON.stringify([n1, n2]));
  check('the paused line is highlighted in the cell', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .cell .pc-debug-line')));
  await p.keyboard.press('F5');
  await p.waitForFunction(() => !window.pycode.app.debugging, { timeout: 20000 }).catch(() => {});
  await sleep(400);
  check('…and the cell output appears when it finishes', /b is 15/.test(await p.evaluate(() => document.querySelector('.view:not(.hidden) .outputs')?.textContent ?? '')));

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
  await p.waitForFunction(() => window.pycode.app.tabs.length > 0, { timeout: 15000 }).catch(() => {});
  const tabsNow = await p.evaluate(() => JSON.stringify([window.pycode.app.tabs.map((t) => t.path), localStorage.getItem('pycode:workspace')]));
  check('open tabs are restored', /test\.ipynb/.test(JSON.parse(tabsNow)[0].join()), tabsNow);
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

  // Bundled packages load on first import even when the import is hidden inside a library
  // (pandas imports pyarrow for Parquet and openpyxl for Excel only when needed).
  if (hasPkg('xlrd')) {
    await p.evaluate(() => window.pycode.python.call('write', '/workspace/hidden.py', 'import importlib\nname = "xl" + "rd"\nmod = importlib.import_module(name)\nprint("loaded", mod.__name__)\n'));
    await typeTerm(p, 'python hidden.py');
    const hidden = (await waitTerm(p, /python hidden\.py[\s\S]*(loaded xlrd|Error)/, 60000)).split('python hidden.py').pop();
    check('bundled packages load on first import, even hidden imports', /loaded xlrd/.test(hidden), hidden.slice(-300));
  }

  // Interactive charts: plotly is bundled in the hosted app.
  const charts = {
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [
      { cell_type: 'code', id: 'p1', metadata: {}, execution_count: null, outputs: [], source: 'import plotly.graph_objects as go\nfig = go.Figure(go.Bar(x=["a", "b", "c"], y=[3, 1, 2]))\nfig' },
      { cell_type: 'code', id: 'p2', metadata: {}, execution_count: null, outputs: [], source: 'class Scripted:\n    def _repr_html_(self):\n        return "<div id=x>waiting</div><script>document.getElementById(\'x\').textContent = \'scripted ok\'</script>"\nScripted()' },
    ],
  };
  await p.evaluate((s) => window.pycode.python.call('write', '/workspace/charts.ipynb', s), JSON.stringify(charts));
  await p.evaluate(() => window.pycode.app.open('/workspace/charts.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .cell', { timeout: 30000 });
  await sleep(600);
  await (await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Run all/.test(b.textContent)))).click();
  await p.waitForSelector('.view:not(.hidden) .chart.plotly .main-svg', { timeout: 120000 }).catch(() => {});
  check('Plotly figures are interactive charts (offline plotly.js)', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .chart.plotly .main-svg')), await p.evaluate(() => document.querySelector('.view:not(.hidden) .outputs')?.innerText.slice(0, 400)));
  await sleep(1500);
  const frameText = await p.evaluate(() => document.querySelector('.view:not(.hidden) iframe')?.getAttribute('sandbox') ?? '');
  check('HTML with scripts runs in a sandboxed frame', frameText === 'allow-scripts allow-popups', frameText);
  await p.screenshot({ path: 'test-output/charts.png' });

  // Table viewer for notebook DataFrames; Parquet and Excel previews; Altair and Plotly Express (all bundled here).
  if (['pandas', 'pyarrow', 'openpyxl', 'altair', 'plotly'].every(hasPkg)) {
  const dataNb = {
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [
      { cell_type: 'code', id: 'd1', metadata: {}, execution_count: null, outputs: [], source: 'import pandas as pd\nsales = pd.read_csv("data/orders.csv")\nsales.to_parquet("orders.parquet")\nwith pd.ExcelWriter("book.xlsx") as w:\n    sales.head(20).to_excel(w, sheet_name="first", index=False)\n    sales.tail(5).to_excel(w, sheet_name="last", index=False)\nlen(sales)' },
      { cell_type: 'code', id: 'd2', metadata: {}, execution_count: null, outputs: [], source: 'import altair as alt\nalt.Chart(sales.head(50)).mark_bar().encode(x="status", y="count()")' },
      { cell_type: 'code', id: 'd3', metadata: {}, execution_count: null, outputs: [], source: 'import plotly.express as px\npx.histogram(sales, x="delivery_fee")' },
    ],
  };
  await p.evaluate((s) => window.pycode.python.call('write', '/workspace/datafeat.ipynb', s), JSON.stringify(dataNb));
  await p.evaluate(() => window.pycode.app.open('/workspace/datafeat.ipynb'));
  await p.waitForSelector('.view:not(.hidden) .cell', { timeout: 30000 });
  await sleep(600);
  await (await p.evaluateHandle(() => [...document.querySelectorAll('.view:not(.hidden) .bar button')].find((b) => /Run all/.test(b.textContent)))).click();
  await sleep(500);
  await p.waitForFunction(() => !window.pycode.app.busy && !document.querySelector('.view:not(.hidden) .spin'), { timeout: 300000 });
  await p.waitForSelector('.view:not(.hidden) .chart.vega svg, .view:not(.hidden) .chart.vega canvas', { timeout: 60000 }).catch(() => {});
  const dErr = await p.evaluate(() => [...document.querySelectorAll('.view:not(.hidden) .outputs .error, .view:not(.hidden) .outputs pre.stderr')].map((e) => e.textContent.slice(-300)));
  const altairOut = await p.evaluate(() => {
    const c = document.querySelectorAll('.view:not(.hidden) .cell')[1];
    return { text: c?.querySelector('.outputs')?.innerText.slice(0, 500), html: c?.querySelector('.outputs')?.innerHTML.slice(0, 600) };
  });
  check('Altair charts render (Vega-Lite)', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .chart.vega svg, .view:not(.hidden) .chart.vega canvas')), JSON.stringify({ dErr, altairOut }));
  check('Plotly Express charts render', await p.evaluate(() => !!document.querySelector('.view:not(.hidden) .chart.plotly .main-svg')), JSON.stringify(dErr));
  await p.screenshot({ path: 'test-output/altair.png' });
  await p.evaluate(() => { window.pycode.app.panelOpen = true; window.pycode.app.panel = 'variables'; window.pycode.app.variablesVersion++; });
  await p.waitForSelector('.pane button.open', { timeout: 20000 }).catch(() => {});
  await p.evaluate(() => [...document.querySelectorAll('.pane button.open')].find((b) => /sales/.test(b.textContent))?.click());
  await p.waitForSelector('.view:not(.hidden) .viewer tbody tr', { timeout: 30000 }).catch(() => {});
  const fv = await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '');
  check('Variables panel opens a DataFrame in the table viewer', /650 rows × 5 columns/.test(fv), fv);
  await p.evaluate(() => window.pycode.app.open('/workspace/orders.parquet'));
  await p.waitForSelector('.view:not(.hidden) .viewer tbody tr', { timeout: 60000 }).catch(() => {});
  check('Parquet files open as tables', /650 rows/.test(await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '')));
  await p.evaluate(() => window.pycode.app.open('/workspace/book.xlsx'));
  await p.waitForSelector('.view:not(.hidden) .viewer select', { timeout: 60000 }).catch(() => {});
  const xl1 = await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '');
  await p.select('.view:not(.hidden) .viewer select', 'last').catch(() => {});
  await sleep(1000);
  const xl2 = await p.evaluate(() => document.querySelector('.view:not(.hidden) .viewer .shape')?.textContent ?? '');
  check('Excel files open as tables, with a sheet picker', /^20 rows/.test(xl1) && /^5 rows/.test(xl2), xl1 + ' | ' + xl2);
  } else console.log('  - pandas/pyarrow/openpyxl/altair not all bundled here; skipping data-file tests');

  // Folders on the computer: a private browser folder stands in for the real folder picker.
  await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('course-folder', { create: true });
    const sub = await dir.getDirectoryHandle('week1', { create: true });
    const w = await (await sub.getFileHandle('hello.py', { create: true })).createWritable();
    await w.write('print("hello from disk")\n');
    await w.close();
    window.showDirectoryPicker = async () => dir;
  });
  await p.evaluate(() => window.pycode.app.openLocalFolder());
  await sleep(1500);
  const localTree = await p.evaluate(() => JSON.stringify(window.pycode.app.tree['/local/course-folder'] ?? null));
  check('Open folder… loads a folder from the computer', /week1/.test(localTree), localTree);
  await typeTerm(p, 'cd /local/course-folder/week1 && python hello.py');
  t = await waitTerm(p, /hello from disk/);
  check('scripts in the folder run from the terminal', /hello from disk/.test(t), t.slice(-300));
  await typeTerm(p, 'echo "x = 1" > made_here.py && cd ~');
  await sleep(1500);
  const onDisk = await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('course-folder')).getDirectoryHandle('week1');
    return (await (await dir.getFileHandle('made_here.py')).getFile()).text();
  }).catch((e) => 'ERR ' + e.message);
  check('files made in pycode are saved to the real folder', /x = 1/.test(onDisk), onDisk);
  await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('course-folder')).getDirectoryHandle('week1');
    const w = await (await dir.getFileHandle('from_outside.txt', { create: true })).createWritable();
    await w.write('edited in another program');
    await w.close();
    await window.pycode.app.checkLocalChanges();
  });
  const outside = await p.evaluate(() => window.pycode.python.call('read', '/local/course-folder/week1/from_outside.txt')).catch((e) => 'ERR ' + e);
  check('changes made outside pycode are picked up', outside === 'edited in another program', outside);
  await p.evaluate(() => window.pycode.python.call('remove', '/local/course-folder/week1/made_here.py'));
  await sleep(1500);
  const deleted = await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('course-folder')).getDirectoryHandle('week1');
    try { await dir.getFileHandle('made_here.py'); return false; } catch { return true; }
  });
  check('deleting in pycode deletes in the real folder', deleted);
  const notInBackup = await p.evaluate(async () => {
    const bytes = await window.pycode.python.call('backup');
    return !new TextDecoder('latin1').decode(bytes).includes('course-folder');
  });
  check('computer folders are left out of backups (they are already on disk)', notInBackup);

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

console.log('\nRunner mode (PairPal in Accord)');
{
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.whl': 'application/zip', '.zip': 'application/zip' };
  const appServer = createServer((req, res) => {
    let f = join('dist', decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[extname(f)] || 'application/octet-stream' });
    res.end(readFileSync(f));
  });
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  const runner = await runnerPage(browser, `http://127.0.0.1:${appServer.address().port}/`);
  check('the runner says hello with its Python version', runner.ready?.lang === 'python' && /^Python 3/.test(runner.ready.version), JSON.stringify(runner.ready));
  const a = await runner.run('a', 'x = [4, 8]\nsum(x) / len(x)');
  check('code sent to the runner runs and its output comes back', a.some((m) => m.type === 'display' && m.data['text/plain'] === '6.0'), JSON.stringify(a).slice(0, 300));
  const b = await runner.run('b', 'print(xx)');
  check('errors come back with their hint', b.some((m) => m.type === 'display' && /Did you mean `x`/.test(m.data['text/markdown'] ?? '')), JSON.stringify(b).slice(0, 300));
  await runner.close();
  appServer.close();
}

await browser.close();
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

/** Runner mode (?pair=runner), the way Accord's PairPal embeds the app: from a page on another address. */
async function runnerPage(browser, appUrl) {
  const parentServer = PARENT_HTTP.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><iframe id=f src="${appUrl}?pair=runner"></iframe><script>
      window.msgs = []; addEventListener('message', (e) => e.data?.pp === 1 && msgs.push(e.data));
      window.send = (m) => document.getElementById('f').contentWindow.postMessage({ pp: 1, ...m }, '*');
    </script>`);
  });
  await new Promise((r) => parentServer.listen(0, '127.0.0.1', r));
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${parentServer.address().port}/`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let ready = null;
  for (let i = 0; i < 240 && !ready; i++) {
    await page.evaluate(() => send({ type: 'hello' }));
    await wait(500);
    ready = await page.evaluate(() => msgs.find((m) => m.type === 'ready') ?? null);
  }
  const run = async (id, code) => {
    await page.evaluate((id, code) => send({ type: 'run', id, code }), id, code);
    for (let i = 0; i < 600; i++) {
      const out = await page.evaluate((id) => (msgs.some((m) => m.type === 'done' && m.id === id) ? msgs.filter((m) => m.id === id) : null), id);
      if (out) return out;
      await wait(100);
    }
    return [];
  };
  return { ready, run, close: async () => (await page.close(), parentServer.close()) };
}
