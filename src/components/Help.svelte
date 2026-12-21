<script lang="ts">
  import { app, formatBytes, relPath, BIG_WORKSPACE } from '../state.svelte';
  import Icon from './Icon.svelte';

  let restoreInput: HTMLInputElement;
  $effect(() => {
    app.refreshStorage();
  });
  import { lock } from '../lib/assets';
  import { files } from 'virtual:pycode-assets';

  const isSingleFile = import.meta.env.MODE === 'single';
  const hosted = location.protocol.startsWith('http');
  const bundled = new Set(Object.keys(files).filter((f) => f.startsWith('pkg/')).map((f) => f.slice(4)));
  const featured = ['numpy', 'pandas', 'polars', 'duckdb', 'pyarrow', 'matplotlib', 'seaborn', 'scipy', 'scikit-learn', 'statsmodels', 'openpyxl', 'pytest'];
  const pkgs = featured
    .map((n) => lock.packages[n])
    .filter(Boolean)
    .map((p) => ({ name: p.name, version: (p as any).version as string, offline: bundled.has(p.file_name) }));
</script>

<div class="help">
  <div class="head"><h2>Settings & help</h2></div>

  <section>
    <h3>Settings</h3>
    <label class="row">
      Theme
      <select bind:value={app.settings.theme} onchange={() => app.saveSettings()}>
        <option value="dark">Dark</option>
        <option value="light">Light</option>
      </select>
    </label>
    <label class="row">
      Editor text size
      <select bind:value={app.settings.fontSize} onchange={() => app.saveSettings()}>
        {#each [12, 13, 14, 15, 16, 18, 20, 24] as s}<option value={s}>{s}px</option>{/each}
      </select>
    </label>
    <label class="row check"><input type="checkbox" bind:checked={app.settings.autoSave} onchange={() => app.saveSettings()} /> Save files automatically</label>
    <label class="row check"><input type="checkbox" bind:checked={app.settings.formatOnSave} onchange={() => app.saveSettings()} /> Format Python files when saving (Ruff)</label>
    <label class="row check"><input type="checkbox" bind:checked={app.settings.present} onchange={() => app.saveSettings()} /> Presentation mode: large text for projecting (Ctrl+Alt+P)</label>
    <label class="row check"><input type="checkbox" bind:checked={app.settings.teacher} onchange={() => app.saveSettings()} /> Teacher tools: write exercise checks in notebooks</label>
    <button class="btn small" onclick={() => app.addSamples()}>Add the sample notebooks and data</button>
  </section>

  <section>
    <h3>Keyboard shortcuts</h3>
    <dl>
      <dt><kbd>F5</kbd></dt><dd>Run the current Python file</dd>
      <dt><kbd>Shift</kbd>+<kbd>Enter</kbd></dt><dd>Run a notebook cell and move on</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>Enter</kbd></dt><dd>Run a notebook cell and stay</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>S</kbd></dt><dd>Save</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>Space</kbd></dt><dd>Show suggestions</dd>
      <dt><kbd>F12</kbd></dt><dd>Go to definition</dd>
      <dt><kbd>F2</kbd></dt><dd>Rename a variable or function everywhere</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>.</kbd></dt><dd>Quick fixes for a problem (Ruff)</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>P</kbd></dt><dd>Go to a file by name</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd></dt><dd>Search in all files</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>\</kbd></dt><dd>Open the file in a second editor</dd>
      <dt><kbd>Esc</kbd></dt><dd>In a notebook cell: leave the editor. Then <kbd>A</kbd>/<kbd>B</kbd> add a cell above/below, <kbd>D</kbd><kbd>D</kbd> deletes (<kbd>Z</kbd> undoes), <kbd>M</kbd>/<kbd>Y</kbd> Markdown/code, <kbd>O</kbd> hides output, <kbd>↑</kbd><kbd>↓</kbd> move, <kbd>Enter</kbd> edits</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>P</kbd></dt><dd>Presentation mode (large text)</dd>
      <dt><kbd>F9</kbd></dt><dd>Add or remove a breakpoint (or click left of the line number)</dd>
      <dt>Debugging</dt><dd><kbd>F10</kbd> step over, <kbd>F11</kbd> step into, <kbd>Shift</kbd>+<kbd>F11</kbd> step out, <kbd>F5</kbd> continue, <kbd>Shift</kbd>+<kbd>F5</kbd> stop</dd>
      <dt><kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd></dt><dd>Format the file</dd>
      <dt><kbd>F1</kbd></dt><dd>Command palette (in the editor)</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>`</kbd></dt><dd>Show or hide the terminal</dd>
      <dt><kbd>Ctrl</kbd>+<kbd>C</kbd></dt><dd>Stop a running program (in the terminal)</dd>
    </dl>
  </section>

  <section>
    <h3>Packages</h3>
    <p>Python {app.pythonVersion}. These are ready to import{isSingleFile ? '' : ' and work offline'}:</p>
    <ul class="pkgs">
      {#each pkgs as p}<li><code>{p.name}</code> {p.version}{#if !p.offline}&nbsp;<span class="online">· downloads when first used</span>{/if}</li>{/each}
    </ul>
    <p>Install others in the terminal with <code>pip install name</code> (needs internet). Packages with compiled code that hasn't been built for the browser, such as TensorFlow and PyTorch, can't be installed.</p>
  </section>

  <section>
    <h3>Your files</h3>
    <p>Your files are kept in this browser on this computer. A backup is one .zip of everything: keep it on Google Drive or email it to yourself, and use it to move your work to another computer.</p>
    <div class="btns">
      <button class="btn small primary" onclick={() => app.backup()}><Icon name="archive" size={13} /> Download backup</button>
      <button class="btn small" onclick={() => restoreInput.click()}><Icon name="restore" size={13} /> Restore from backup…</button>
      <button class="btn small" onclick={() => (app.dialog = { kind: 'bin' })}><Icon name="trash" size={13} /> Recycle bin</button>
    </div>
    <p class="small">{app.lastBackup ? `Last backup: ${new Date(app.lastBackup).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'No backup downloaded yet.'}</p>
    {#if app.storage}
      {@const st = app.storage}
      <dl class="usage">
        <dt>Your files</dt><dd>{formatBytes(st.bytes)} · {st.files} file{st.files === 1 ? '' : 's'}</dd>
        <dt>File history</dt><dd>{formatBytes(st.historyBytes)}</dd>
        <dt>Recycle bin</dt><dd>{formatBytes(st.trashBytes)}</dd>
        {#if st.quota}<dt>pycode in total</dt><dd>{formatBytes(st.used)} (includes the app itself)</dd>{/if}
      </dl>
      <div class="meter" title="Your files compared with the 200 MB guideline"><span class:warn={st.bytes > BIG_WORKSPACE} style="width:{Math.min(100, (st.bytes / BIG_WORKSPACE) * 100)}%"></span></div>
      {#if st.largest.length}
        <p class="small">Largest files:</p>
        <ul class="largest">
          {#each st.largest as f}<li><button onclick={() => app.open(f.path)}>{relPath(f.path)}</button><span>{formatBytes(f.size)}</span></li>{/each}
        </ul>
      {/if}
      <p class="small">
        <Icon name="shield" size={12} />
        {st.persisted
          ? 'Protected: the browser won’t clear these files to free up disk space.'
          : 'Not yet protected from automatic clean-up when the disk is full. Installing pycode as an app usually turns this on.'}
      </p>
    {/if}
    <input type="file" accept=".zip,application/zip" hidden bind:this={restoreInput} onchange={() => {
      const f = restoreInput.files?.[0];
      restoreInput.value = '';
      if (f) app.dialog = { kind: 'restore', file: f };
    }} />
  </section>

  <section>
    <h3>Use pycode offline</h3>
    {#if isSingleFile}
      <p>You're using the single-file version: double-click <code>pycode.html</code> to open it without internet.</p>
    {:else if hosted}
      <p><b>Install it as an app:</b> in Chrome or Edge, click the install icon at the right of the address bar. pycode then opens from your desktop and works offline.</p>
      <p><b>Or download one file:</b> <a href="./pycode.html" download>pycode.html</a> runs when you double-click it.</p>
    {/if}
  </section>
</div>

<style>
  .help {
    height: 100%;
    overflow: auto;
    padding-bottom: 20px;
  }
  .head {
    padding: 14px 14px 6px;
  }
  h2 {
    margin: 0;
    font-size: 11.5px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-dim);
    font-weight: 700;
  }
  section {
    padding: 4px 16px 8px;
  }
  h3 {
    font-size: 13.5px;
    margin: 12px 0 8px;
  }
  p {
    font-size: 13px;
    line-height: 1.55;
    color: var(--text-dim);
    margin: 0 0 8px;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 13px;
    margin-bottom: 8px;
  }
  .row.check {
    justify-content: flex-start;
  }
  dl {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 10px;
    font-size: 12.5px;
    margin: 0;
  }
  dt {
    white-space: nowrap;
  }
  dd {
    margin: 0;
    color: var(--text-dim);
  }
  kbd {
    font-family: var(--mono);
    font-size: 11px;
    border: 1px solid var(--border);
    border-bottom-width: 2px;
    border-radius: 4px;
    padding: 0 4px;
    background: var(--input-bg);
  }
  code {
    font-family: var(--mono);
    font-size: 12px;
  }
  .pkgs {
    margin: 0 0 8px;
    padding-left: 18px;
    font-size: 12.5px;
    color: var(--text-dim);
    line-height: 1.8;
  }
  .online {
    color: var(--text-faint);
  }
  a {
    color: var(--accent);
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }
  .btns .btn {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  .small {
    font-size: 12px;
    display: flex;
    gap: 5px;
    align-items: flex-start;
  }
  .usage {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 3px 10px;
    font-size: 12.5px;
    margin: 6px 0 8px;
  }
  .usage dt {
    color: var(--text-dim);
  }
  .usage dd {
    margin: 0;
  }
  .meter {
    height: 6px;
    border-radius: 3px;
    background: var(--input-bg);
    overflow: hidden;
    margin-bottom: 8px;
  }
  .meter span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .meter span.warn {
    background: #e5b450;
  }
  .largest {
    list-style: none;
    margin: 0 0 8px;
    padding: 0;
    font-size: 12px;
  }
  .largest li {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    padding: 2px 0;
  }
  .largest button {
    background: none;
    border: none;
    color: var(--accent);
    font: inherit;
    padding: 0;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
  }
  .largest span {
    color: var(--text-dim);
    white-space: nowrap;
  }
</style>
