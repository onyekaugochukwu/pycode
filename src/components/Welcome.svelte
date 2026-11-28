<script lang="ts">
  import Icon from './Icon.svelte';
  import { app, ROOT } from '../state.svelte';

  const sample = `${ROOT}/notebooks/01_pandas_basics.ipynb`;
  const hasSample = $derived(!!app.tree[`${ROOT}/notebooks`]?.some((f) => f.name === '01_pandas_basics.ipynb') || !!app.tree[ROOT]?.some((f) => f.name === 'notebooks'));
</script>

<div class="welcome">
  <header>
    <svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true"><path d="M31.5 9c-9 0-8.4 3.9-8.4 3.9v4.1h8.6v1.2H19.6S14 17.6 14 26.5s4.9 8.6 4.9 8.6h2.9V31s-.2-4.9 4.8-4.9h8.4s4.7.1 4.7-4.5v-7.7S40.4 9 31.5 9zm-4.7 2.7a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z" fill="#4f9cf7" /><path d="M32.5 55c9 0 8.4-3.9 8.4-3.9V47h-8.6v-1.2h12.1S50 46.4 50 37.5s-4.9-8.6-4.9-8.6h-2.9V33s.2 4.9-4.8 4.9H29s-4.7-.1-4.7 4.5v7.7S23.6 55 32.5 55zm4.7-2.7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z" fill="#f5c542" /></svg>
    <div>
      <h1>pycode</h1>
      <p>Python for data science, in your browser. Notebooks, scripts and a terminal: nothing to install, and your files stay on this computer.</p>
    </div>
  </header>

  <div class="cards">
    <button class="card" onclick={() => app.newFile(ROOT, 'untitled.py')}>
      <span class="ci py"><Icon name="python" size={22} /></span>
      <span class="ct">New Python file</span>
      <span class="cd">Write a script, then press Run (F5). Output appears in the terminal.</span>
    </button>
    <button class="card" onclick={() => app.newFile(ROOT, 'untitled.ipynb')}>
      <span class="ci nb"><Icon name="notebook" size={22} /></span>
      <span class="ct">New notebook</span>
      <span class="cd">Code and notes in cells, with tables and charts under each cell.</span>
    </button>
    {#if hasSample}
      <button class="card" onclick={() => app.open(sample)}>
        <span class="ci data"><Icon name="chart" size={22} /></span>
        <span class="ct">Open the pandas notebook</span>
        <span class="cd">Explore the Naija Mart store data with pandas and matplotlib.</span>
      </button>
    {/if}
  </div>

  <section class="tips">
    <h2>Good to know</h2>
    <ul>
      <li><kbd>F5</kbd> runs the current script · <kbd>Shift</kbd>+<kbd>Enter</kbd> runs a notebook cell · <kbd>Ctrl</kbd>+<kbd>`</kbd> shows the terminal</li>
      <li>Suggestions appear as you type. Hover over a name for its help, or press <kbd>Ctrl</kbd>+<kbd>Space</kbd>.</li>
      <li>In the terminal: <code>python file.py</code>, <code>pip install name</code>, <code>pytest</code>, <code>ls</code>, <code>cd</code>… Type <code>help</code> for the list.</li>
      <li>pandas, Polars, DuckDB, NumPy, matplotlib, seaborn, SciPy, scikit-learn and statsmodels are ready to <code>import</code>.</li>
    </ul>
  </section>
</div>

<style>
  .welcome {
    max-width: 900px;
    margin: 0 auto;
    padding: 56px 32px 40px;
  }
  header {
    display: flex;
    gap: 18px;
    align-items: center;
    margin-bottom: 32px;
  }
  h1 {
    font-size: 34px;
    margin: 0;
    letter-spacing: -0.02em;
  }
  header p {
    margin: 4px 0 0;
    color: var(--text-dim);
    font-size: 15.5px;
    line-height: 1.5;
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 14px;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    text-align: left;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
    color: var(--text);
    font: inherit;
    cursor: pointer;
    transition:
      border-color 0.15s,
      transform 0.15s;
  }
  .card:hover {
    border-color: var(--accent);
    transform: translateY(-2px);
  }
  .ci {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--row-hover);
  }
  .ci.py {
    color: #f5c542;
  }
  .ci.nb {
    color: #f0883e;
  }
  .ci.data {
    color: #3fb27f;
  }
  .ct {
    font-weight: 600;
    font-size: 15px;
  }
  .cd {
    color: var(--text-dim);
    font-size: 13px;
    line-height: 1.5;
  }
  .tips {
    margin-top: 34px;
    padding-top: 18px;
    border-top: 1px solid var(--border);
  }
  h2 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-dim);
    margin: 0 0 10px;
  }
  ul {
    margin: 0;
    padding-left: 18px;
    color: var(--text-dim);
    font-size: 13.5px;
    line-height: 2;
  }
  kbd {
    font-family: var(--mono);
    font-size: 11.5px;
    border: 1px solid var(--border);
    border-bottom-width: 2px;
    border-radius: 4px;
    padding: 0 5px;
    background: var(--input-bg);
  }
  code {
    font-family: var(--mono);
    font-size: 12.5px;
    background: var(--input-bg);
    padding: 1px 5px;
    border-radius: 4px;
  }
</style>
