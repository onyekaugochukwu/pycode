<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import DOMPurify from 'dompurify';
  import { marked } from 'marked';
  import { monaco } from '../editor/setup';
  import { python } from '../python/client';
  import { app, relPath, flushers } from '../state.svelte';
  import CellEditor from './CellEditor.svelte';
  import Output, { type NbOutput } from './Output.svelte';
  import Icon from './Icon.svelte';

  let { path }: { path: string } = $props();

  interface Cell {
    id: string;
    type: 'code' | 'markdown' | 'raw';
    model: monaco.editor.ITextModel;
    outputs: NbOutput[];
    count: number | null;
    running: boolean;
    queued: boolean;
    editing: boolean;
    metadata: Record<string, unknown>;
    input: { id: number; prompt: string; value: string } | null;
  }

  let cells = $state<Cell[]>([]);
  let meta: Record<string, unknown> = {};
  let error = $state('');
  let focused = $state<string | null>(null);
  let autofocusId = $state<string | null>(null);
  let counter = 0;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  const editors: Record<string, CellEditor> = {};

  const targetOf = (id: string) => `cell:${path}#${id}`;
  const join = (v: unknown) => (Array.isArray(v) ? v.join('') : String(v ?? ''));
  let idSeq = 0;
  const newId = () => `c${Date.now().toString(36)}${(idSeq++).toString(36)}`;

  function makeCell(type: Cell['type'], source = '', extra: Partial<Cell> = {}): Cell {
    const id = extra.id ?? newId();
    const model = monaco.editor.createModel(source, type === 'code' ? 'python' : 'markdown', monaco.Uri.parse(`cell:${path}?${id}`));
    model.onDidChangeContent(() => markDirty());
    return { id, type, model, outputs: [], count: null, running: false, queued: false, editing: type !== 'markdown' || !source, metadata: {}, input: null, ...extra };
  }

  async function load() {
    try {
      const text: string = await python.call('read', path);
      const nb = text.trim() ? JSON.parse(text) : { cells: [] };
      meta = nb.metadata ?? {};
      cells = (nb.cells ?? []).map((c: any) =>
        makeCell(c.cell_type === 'markdown' ? 'markdown' : c.cell_type === 'raw' ? 'raw' : 'code', join(c.source), {
          id: c.id && !cells.some((x) => x.id === c.id) ? String(c.id) : undefined,
          outputs: (c.outputs ?? []).map((o: any) => ({ ...o, text: o.text !== undefined ? join(o.text) : undefined })),
          count: c.execution_count ?? null,
          metadata: c.metadata ?? {},
          editing: c.cell_type !== 'markdown' || !join(c.source).trim(),
        }),
      );
      if (!cells.length) cells.push(makeCell('code'));
      app.setDirty(path, false);
    } catch (e: any) {
      error = `This notebook could not be read: ${e?.message ?? e}`;
    }
  }

  function serialize(): string {
    const lines = (s: string) => s.split(/(?<=\n)/);
    return JSON.stringify(
      {
        cells: cells.map((c) => {
          const base = { cell_type: c.type, id: c.id, metadata: c.metadata, source: lines(c.model.getValue()) };
          if (c.type !== 'code') return base;
          return {
            ...base,
            execution_count: c.count,
            outputs: c.outputs.map((o) => (o.output_type === 'stream' ? { ...o, text: lines(o.text) } : o)),
          };
        }),
        metadata: { ...meta, kernelspec: { name: 'python3', display_name: 'Python 3 (pycode)', language: 'python' }, language_info: { name: 'python', version: app.pythonVersion } },
        nbformat: 4,
        nbformat_minor: 5,
      },
      null,
      1,
    );
  }

  async function save() {
    clearTimeout(saveTimer);
    await app.writeFile(path, serialize());
  }

  function markDirty() {
    app.setDirty(path, true);
    if (app.settings.autoSave) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 1200);
    }
  }

  /* ---------------- running ---------------- */

  let queue: Promise<unknown> = Promise.resolve();

  function runCell(cell: Cell): Promise<boolean> {
    if (cell.type !== 'code') {
      cell.editing = false;
      return Promise.resolve(true);
    }
    cell.queued = true;
    const p = queue.then(async () => {
      cell.queued = false;
      cell.running = true;
      cell.outputs = [];
      try {
        const ok: boolean = await python.call('runCell', path, cell.model.getValue(), targetOf(cell.id));
        cell.count = ++counter;
        return ok;
      } catch (e: any) {
        cell.outputs.push({ output_type: 'stream', name: 'stderr', text: String(e?.message ?? e) + '\n' });
        return false;
      } finally {
        cell.running = false;
        cell.input = null;
        markDirty();
      }
    });
    queue = p.catch(() => {});
    return p;
  }

  async function runAndMove(cell: Cell, how: 'stay' | 'next' | 'insert') {
    const i = cells.indexOf(cell);
    runCell(cell);
    if (how === 'stay') return;
    if (how === 'insert' || i === cells.length - 1) {
      const c = makeCell('code');
      cells.splice(i + 1, 0, c);
      autofocusId = c.id;
      await tick();
    }
    const next = cells[i + 1];
    if (next) {
      if (next.type === 'markdown') next.editing = true;
      await tick();
      editors[next.id]?.focus();
    }
  }

  async function runAll() {
    for (const c of cells) {
      if (c.type === 'markdown') c.editing = !c.model.getValue().trim();
      else if (!(await runCell(c))) break;
    }
  }

  async function restart(clear = false) {
    await python.call('restartNotebook', path);
    counter = 0;
    for (const c of cells) {
      c.count = null;
      if (clear) c.outputs = [];
    }
    app.variablesVersion++;
    app.toast('info', clear ? 'Restarted: variables and outputs cleared.' : 'Restarted: variables cleared. Run the cells again from the top.');
    if (clear) markDirty();
  }

  async function stop() {
    const how = await python.stop();
    if (how === 'restarted') {
      for (const c of cells) {
        c.running = c.queued = false;
        c.input = null;
      }
      counter = 0;
      app.toast('info', 'Python was restarted to stop the code. Variables were cleared; run the cells again from the top.');
    }
  }

  function clearOutputs() {
    for (const c of cells) {
      c.outputs = [];
      c.count = null;
    }
    markDirty();
  }

  /* ---------------- editing ---------------- */

  function addCell(type: 'code' | 'markdown', after?: Cell) {
    const c = makeCell(type);
    const i = after ? cells.indexOf(after) + 1 : cells.length;
    cells.splice(i, 0, c);
    autofocusId = c.id;
    markDirty();
  }

  function remove(cell: Cell) {
    const i = cells.indexOf(cell);
    cells.splice(i, 1);
    cell.model.dispose();
    if (!cells.length) cells.push(makeCell('code'));
    markDirty();
  }

  function move(cell: Cell, d: -1 | 1) {
    const i = cells.indexOf(cell);
    const j = i + d;
    if (j < 0 || j >= cells.length) return;
    [cells[i], cells[j]] = [cells[j], cells[i]];
    markDirty();
  }

  function toggleType(cell: Cell) {
    const i = cells.indexOf(cell);
    const type = cell.type === 'code' ? 'markdown' : 'code';
    const c = makeCell(type, cell.model.getValue(), { id: undefined, editing: true });
    cell.model.dispose();
    cells[i] = c;
    markDirty();
  }

  function submitInput(cell: Cell) {
    if (!cell.input) return;
    const { id, value, prompt } = cell.input;
    cell.outputs.push({ output_type: 'stream', name: 'stdout', text: value + '\n' });
    cell.input = null;
    void prompt;
    python.sendInput(id, value);
  }

  const md = (s: string) => DOMPurify.sanitize(marked.parse(s || '*Empty markdown cell. Double-click to edit.*') as string);

  onMount(async () => {
    await python.ready.catch(() => {});
    await load();
    unlisten = python.on((e) => {
      const t = (e.data as { target?: string }).target;
      if (!t?.startsWith(`cell:${path}#`)) return;
      const cell = cells.find((c) => targetOf(c.id) === t);
      if (!cell) return;
      if (e.event === 'stream') {
        const last = cell.outputs[cell.outputs.length - 1];
        if (last?.output_type === 'stream' && last.name === e.data.name) last.text += e.data.text;
        else cell.outputs.push({ output_type: 'stream', name: e.data.name, text: e.data.text });
      } else if (e.event === 'display') {
        cell.outputs.push({ output_type: 'display_data', data: e.data.data, metadata: {} });
      } else if (e.event === 'result') {
        cell.outputs.push({ output_type: 'execute_result', data: e.data.data, metadata: {}, execution_count: counter + 1 });
      } else if (e.event === 'error') {
        cell.outputs.push({ output_type: 'error', ename: e.data.ename, evalue: e.data.evalue, traceback: [] });
      } else if (e.event === 'input') {
        cell.input = { id: e.data.id, prompt: e.data.prompt, value: '' };
      }
    });
  });

  const flush = () => (app.tabs.find((t) => t.path === path)?.dirty ? save() : undefined);
  flushers.add(flush);

  onDestroy(() => {
    flushers.delete(flush);
    unlisten?.();
    if (saveTimer && app.settings.autoSave) save();
    clearTimeout(saveTimer);
    for (const c of cells) c.model.dispose();
  });

  function onKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      save();
    }
  }

  const running = $derived(cells.some((c) => c.running || c.queued));
</script>

<svelte:window onkeydown={onKey} />

<div class="nb">
  <div class="bar">
    <span class="crumbs">{relPath(path).split('/').join(' › ')}</span>
    <span class="sep"></span>
    <button class="btn ghost small" onclick={() => addCell('code', cells.find((c) => c.id === focused))}><Icon name="plus" size={13} /> Code</button>
    <button class="btn ghost small" onclick={() => addCell('markdown', cells.find((c) => c.id === focused))}><Icon name="plus" size={13} /> Markdown</button>
    <span class="sep"></span>
    <button class="btn ghost small" onclick={runAll} disabled={app.status !== 'ready'} title="Run every cell from the top"><Icon name="play" size={12} /> Run all</button>
    {#if running}
      <button class="btn ghost small danger" onclick={stop} title="Stop the running cell"><Icon name="x" size={13} /> Stop</button>
    {/if}
    <button class="btn ghost small" onclick={() => restart(false)} title="Forget all variables"><Icon name="refresh" size={13} /> Restart</button>
    <button class="btn ghost small" onclick={clearOutputs}>Clear outputs</button>
    <span class="grow"></span>
    <span class="kernel"><span class="dot" class:ready={app.status === 'ready' && !running} class:loading={app.status === 'starting' || running}></span>Python {app.pythonVersion}</span>
  </div>

  <div class="cells">
    {#if error}
      <div class="nb-error">{error}</div>
    {/if}
    {#each cells as cell, i (cell.id)}
      <div class="cell" class:focused={focused === cell.id} class:code={cell.type === 'code'} onfocusin={() => (focused = cell.id)} role="group">
        <div class="gutter">
          {#if cell.type === 'code'}
            <button class="run" onclick={() => runCell(cell)} disabled={app.status !== 'ready'} title="Run cell (Shift+Enter)">
              {#if cell.running}<span class="spin"></span>{:else}<Icon name="play" size={12} />{/if}
            </button>
            <span class="count">[{cell.running ? '*' : cell.queued ? '…' : (cell.count ?? ' ')}]</span>
          {/if}
        </div>
        <div class="body">
          {#if cell.type === 'markdown' && !cell.editing}
            <div class="markdown" ondblclick={() => (cell.editing = true)} role="document">{@html md(cell.model.getValue())}</div>
          {:else}
            <CellEditor
              bind:this={editors[cell.id]}
              model={cell.model}
              language={cell.type === 'code' ? 'python' : 'markdown'}
              autofocus={autofocusId === cell.id}
              onRun={(how) => runAndMove(cell, how)}
              onFocus={() => {
                focused = cell.id;
                app.notebook = path;
              }}
            />
          {/if}
          {#if cell.outputs.length || cell.input}
            <div class="outputs">
              {#each cell.outputs as o}<Output output={o} />{/each}
              {#if cell.input}
                <form class="input" onsubmit={(e) => (e.preventDefault(), submitInput(cell))}>
                  <label>
                    <span>{cell.input.prompt || 'input:'}</span>
                    <!-- svelte-ignore a11y_autofocus -->
                    <input bind:value={cell.input.value} autofocus />
                  </label>
                  <button class="btn small" type="submit">Enter</button>
                </form>
              {/if}
            </div>
          {/if}
        </div>
        <div class="tools">
          <button onclick={() => move(cell, -1)} disabled={i === 0} title="Move up">↑</button>
          <button onclick={() => move(cell, 1)} disabled={i === cells.length - 1} title="Move down">↓</button>
          <button onclick={() => toggleType(cell)} title="Switch between code and markdown">{cell.type === 'code' ? 'M↓' : '{ }'}</button>
          <button onclick={() => remove(cell)} title="Delete cell"><Icon name="trash" size={12} /></button>
        </div>
      </div>
      <div class="between">
        <button onclick={() => addCell('code', cell)}>+ Code</button>
        <button onclick={() => addCell('markdown', cell)}>+ Markdown</button>
      </div>
    {/each}
  </div>
</div>

<style>
  .nb {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 10px;
    min-height: 34px;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .crumbs {
    font-size: 12.5px;
    color: var(--text-dim);
  }
  .sep {
    width: 1px;
    height: 18px;
    background: var(--border);
    margin: 0 4px;
  }
  .grow {
    flex: 1;
  }
  .danger {
    color: var(--danger) !important;
  }
  .kernel {
    display: flex;
    gap: 6px;
    align-items: center;
    font-size: 12px;
    color: var(--text-dim);
  }
  .cells {
    flex: 1;
    overflow: auto;
    padding: 14px 18px 120px 6px;
  }
  .nb-error {
    color: var(--danger);
    padding: 12px;
  }
  .cell {
    display: grid;
    grid-template-columns: 64px 1fr 28px;
    gap: 6px;
    border-radius: 8px;
    padding: 4px 4px 4px 0;
    border: 1px solid transparent;
    position: relative;
  }
  .cell.focused {
    border-color: var(--border);
    background: var(--panel);
  }
  .cell.focused::before {
    content: '';
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 6px;
    width: 3px;
    border-radius: 2px;
    background: var(--accent);
  }
  .gutter {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    padding-top: 6px;
  }
  .run {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 1px solid var(--border);
    background: var(--input-bg);
    color: var(--text-dim);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .run:hover:not(:disabled) {
    color: var(--ok);
    border-color: var(--ok);
  }
  .count {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-faint);
  }
  .spin {
    width: 12px;
    height: 12px;
    border: 2px solid var(--text-faint);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .body {
    min-width: 0;
  }
  .code .body > :global(.cell-editor) {
    border: 1px solid var(--border);
  }
  .markdown {
    padding: 4px 12px;
    font-size: 14.5px;
    line-height: 1.6;
    cursor: text;
  }
  .markdown :global(h1) {
    font-size: 24px;
    margin: 6px 0;
  }
  .markdown :global(h2) {
    font-size: 19px;
  }
  .markdown :global(code) {
    font-family: var(--mono);
    background: var(--input-bg);
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 0.9em;
  }
  .outputs {
    padding: 6px 0 2px;
  }
  .input {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 4px 10px;
    font-family: var(--mono);
    font-size: 12.8px;
  }
  .input label {
    display: flex;
    gap: 8px;
    align-items: center;
    flex: 1;
  }
  .input input {
    flex: 1;
    font-family: var(--mono);
  }
  .tools {
    display: flex;
    flex-direction: column;
    gap: 2px;
    opacity: 0;
    padding-top: 4px;
  }
  .cell:hover .tools,
  .cell.focused .tools {
    opacity: 1;
  }
  .tools button {
    background: none;
    border: none;
    color: var(--text-faint);
    cursor: pointer;
    font-size: 11px;
    padding: 3px 0;
    border-radius: 4px;
    font-family: var(--mono);
  }
  .tools button:hover:not(:disabled) {
    color: var(--text);
    background: var(--row-hover);
  }
  .between {
    display: flex;
    justify-content: center;
    gap: 8px;
    height: 14px;
    opacity: 0;
    transition: opacity 0.1s;
  }
  .between:hover {
    opacity: 1;
  }
  .between button {
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: 10px;
    font-size: 11px;
    padding: 0 10px;
    cursor: pointer;
  }
</style>
