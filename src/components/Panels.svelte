<script lang="ts">
  import { python } from '../python/client';
  import { app, baseName, relPath } from '../state.svelte';
  import { revealers } from '../editor/models';
  import { figureListeners } from '../terminal/shell';
  import Icon from './Icon.svelte';

  let { panel }: { panel: 'variables' | 'problems' | 'plots' } = $props();

  /* ---- variables of the active notebook ---- */
  let vars = $state<{ name: string; type: string; size: string; value: string }[]>([]);
  $effect(() => {
    app.variablesVersion;
    const nb = app.notebook;
    if (panel !== 'variables' || !nb || app.status !== 'ready' || app.busy) return;
    python.call('variables', nb).then((v) => (vars = v)).catch(() => (vars = []));
  });

  /* ---- problems ---- */
  const problems = $derived(
    Object.entries(app.problems)
      .filter(([p]) => app.tabs.some((t) => t.path === p))
      .flatMap(([path, list]) => list.map((pr) => ({ ...pr, path }))),
  );
  function go(path: string, line: number, column: number) {
    app.open(path);
    setTimeout(() => revealers.get(path)?.(line, column), 100);
  }

  /* ---- plots from scripts ---- */
  let plots = $state<string[]>([]);
  figureListeners.add((data) => {
    if (data['image/png']) {
      plots = [data['image/png'], ...plots].slice(0, 20);
      app.panelOpen = true;
      app.panel = 'plots';
    }
  });
</script>

{#if panel === 'variables'}
  <div class="pane">
    {#if !app.notebook}
      <p class="empty">Run a notebook cell to see its variables here.</p>
    {:else if !vars.length}
      <p class="empty">No variables yet in {baseName(app.notebook)}.</p>
    {:else}
      <table>
        <thead><tr><th>Name</th><th>Type</th><th>Size</th><th>Value</th></tr></thead>
        <tbody>
          {#each vars as v}
            <tr><td class="name">{v.name}</td><td class="type">{v.type}</td><td class="size">{v.size}</td><td class="value" title={v.value}>{v.value}</td></tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </div>
{:else if panel === 'problems'}
  <div class="pane">
    {#if !problems.length}
      <p class="empty">No problems found in open files.</p>
    {:else}
      {#each problems as p}
        <button class="problem" onclick={() => go(p.path, p.line, p.column)}>
          <span class="sev {p.severity}"><Icon name={p.severity === 'error' ? 'x' : 'warning'} size={13} /></span>
          <span class="msg">{p.message}</span>
          <span class="where">{relPath(p.path)} [{p.line}, {p.column}] · {p.code}</span>
        </button>
      {/each}
    {/if}
  </div>
{:else}
  <div class="pane plots">
    {#if !plots.length}
      <p class="empty">Figures from scripts (plt.show()) appear here. In notebooks they appear under the cell.</p>
    {:else}
      {#each plots as p}<img alt="Figure" src="data:image/png;base64,{p}" />{/each}
    {/if}
  </div>
{/if}

<style>
  .pane {
    height: 100%;
    overflow: auto;
    padding: 4px 12px;
  }
  .empty {
    color: var(--text-dim);
    font-size: 13px;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    font-size: 12.5px;
  }
  th {
    text-align: left;
    color: var(--text-dim);
    font-weight: 600;
    padding: 5px 10px;
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    background: var(--panel);
  }
  td {
    padding: 4px 10px;
    border-bottom: 1px solid var(--grid-line);
    font-family: var(--mono);
    white-space: nowrap;
  }
  .name {
    color: var(--fn-color, #82aaff);
  }
  .type,
  .size {
    color: var(--text-dim);
  }
  .value {
    max-width: 600px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .problem {
    display: flex;
    gap: 8px;
    align-items: center;
    width: 100%;
    background: none;
    border: none;
    color: var(--text);
    text-align: left;
    padding: 4px 4px;
    font: inherit;
    font-size: 13px;
    cursor: pointer;
    border-radius: 4px;
  }
  .problem:hover {
    background: var(--row-hover);
  }
  .sev.error {
    color: var(--danger);
  }
  .sev.warning {
    color: #e5b450;
  }
  .sev {
    display: inline-flex;
  }
  .where {
    color: var(--text-faint);
    font-size: 12px;
    white-space: nowrap;
  }
  .msg {
    flex: 0 1 auto;
  }
  .plots {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
    align-items: flex-start;
    padding: 10px 12px;
  }
  .plots img {
    max-height: 100%;
    max-width: 100%;
    background: #fff;
    border-radius: 6px;
  }
</style>
