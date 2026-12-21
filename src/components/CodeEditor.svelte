<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { monaco, lint, formatPython } from '../editor/setup';
  import { openModel, getEntry, reloadIfClean, revealers } from '../editor/models';
  import { app, relPath, flushers, debugRevealers } from '../state.svelte';
  import { terminal } from '../terminal/instance';
  import Icon from './Icon.svelte';
  import DOMPurify from 'dompurify';
  import { marked } from 'marked';

  let { path }: { path: string } = $props();

  let host: HTMLDivElement;
  let editor: monaco.editor.IStandaloneCodeEditor | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let lintTimer: ReturnType<typeof setTimeout> | undefined;
  let loadError = $state('');
  const isPython = $derived(/\.pyw?$/i.test(path));
  const isMarkdown = $derived(/\.(md|markdown)$/i.test(path));
  let preview = $state(false);
  let previewHtml = $state('');
  function renderPreview() {
    const e = getEntry(path);
    if (e) previewHtml = DOMPurify.sanitize(marked.parse(e.model.getValue()) as string);
  }

  async function save() {
    const e = getEntry(path);
    if (!e) return;
    clearTimeout(saveTimer);
    if (app.settings.formatOnSave && isPython) {
      try {
        const formatted = await formatPython(e.model.getValue());
        if (formatted !== e.model.getValue()) e.model.pushEditOperations([], [{ range: e.model.getFullModelRange(), text: formatted }], () => null);
      } catch {
        /* syntax error: save as is */
      }
    }
    const version = e.model.getAlternativeVersionId();
    await app.writeFile(path, e.model.getValue());
    e.savedVersion = version;
    app.setDirty(path, e.model.getAlternativeVersionId() !== e.savedVersion);
  }

  export async function run() {
    await save();
    app.panelOpen = true;
    app.panel = 'terminal';
    const shell = terminal.shell;
    if (!shell) return;
    const target = path.startsWith(shell.cwd + '/') ? path.slice(shell.cwd.length + 1) : path;
    await shell.run(`python ${/\s/.test(target) ? `"${target}"` : target}`);
  }

  export async function debug() {
    await save();
    app.panelOpen = true;
    app.panel = 'terminal';
    const shell = terminal.shell;
    if (!shell) return;
    const target = path.startsWith(shell.cwd + '/') ? path.slice(shell.cwd.length + 1) : path;
    await shell.run(`debug ${/\s/.test(target) ? `"${target}"` : target}`);
  }

  /* breakpoints (red dots) and the line where the debugger is paused */
  let decorations: monaco.editor.IEditorDecorationsCollection | undefined;
  $effect(() => {
    const bps = app.breakpoints[path] ?? [];
    const paused = app.debug && app.debug.file === path ? app.debug.line : null;
    if (!editor) return;
    decorations ??= editor.createDecorationsCollection();
    decorations.set([
      ...bps.map((line) => ({ range: new monaco.Range(line, 1, line, 1), options: { glyphMarginClassName: 'pc-breakpoint', glyphMarginHoverMessage: { value: 'Breakpoint: the debugger stops here (click or F9 to remove)' }, stickiness: 1 } })),
      ...(paused ? [{ range: new monaco.Range(paused, 1, paused, 1), options: { isWholeLine: true, className: 'pc-debug-line', glyphMarginClassName: 'pc-debug-arrow' } }] : []),
    ]);
  });

  async function runLint() {
    const e = getEntry(path);
    if (e) app.problems[path] = await lint(e.model);
  }

  onMount(async () => {
    let entry;
    try {
      entry = await openModel(path);
    } catch (err: any) {
      loadError = String(err?.message ?? err);
      return;
    }
    editor = monaco.editor.create(host, {
      model: entry.model,
      theme: app.settings.theme === 'dark' ? 'pycode-dark' : 'pycode-light',
      fontSize: app.fontSize,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'SF Mono', Menlo, monospace",
      fontLigatures: true,
      automaticLayout: true,
      minimap: { enabled: true, scale: 1, renderCharacters: false },
      scrollBeyondLastLine: false,
      tabSize: 4,
      insertSpaces: true,
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: 'active', indentation: true },
      stickyScroll: { enabled: true },
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      suggest: { showStatusBar: true, preview: true },
      quickSuggestions: { other: true, comments: false, strings: false },
      parameterHints: { enabled: true },
      padding: { top: 8 },
      glyphMargin: isPython,
      'semanticHighlighting.enabled': false,
    } as monaco.editor.IStandaloneEditorConstructionOptions);
    // Actions, not addCommand: addCommand shortcuts are global, so with several files open
    // Ctrl+S / F5 would act on whichever editor was created last.
    editor.addAction({ id: 'pycode.save', label: 'Save', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS], run: () => void save() });
    editor.addAction({ id: 'pycode.run-file', label: 'Run this file in the terminal', keybindings: [monaco.KeyCode.F5], run: () => void (isPython ? run() : undefined) });
    if (isPython) {
      editor.addAction({
        id: 'pycode.toggle-breakpoint',
        label: 'Toggle breakpoint',
        keybindings: [monaco.KeyCode.F9],
        run: (ed) => {
          const line = ed.getPosition()?.lineNumber;
          if (line) app.toggleBreakpoint(path, line);
        },
      });
      editor.addAction({ id: 'pycode.debug-file', label: 'Debug this file (step by step)', run: () => void debug() });
      // Click in the margin left of the line numbers to add or remove a breakpoint.
      editor.onMouseDown((e) => {
        if (e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN && e.target.position) app.toggleBreakpoint(path, e.target.position.lineNumber);
      });
    }
    editor.onDidChangeModelContent(() => {
      const e = getEntry(path)!;
      app.setDirty(path, e.model.getAlternativeVersionId() !== e.savedVersion);
      clearTimeout(lintTimer);
      lintTimer = setTimeout(runLint, 300);
      if (app.settings.autoSave) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(save, 1000);
      }
      if (preview) renderPreview();
    });
    editor.onDidChangeCursorPosition((e) => (app.cursor = { line: e.position.lineNumber, column: e.position.column }));
    revealers.set(path, (line, column) => {
      editor?.revealLineInCenter(line);
      editor?.setPosition({ lineNumber: line, column });
      editor?.focus();
    });
    runLint();
    editor.focus();
    debugRevealers.add(revealPaused);
  });

  function revealPaused(p: string, line: number) {
    if (p === path) editor?.revealLineInCenterIfOutsideViewport(line);
  }

  const flush = () => (app.tabs.find((t) => t.path === path)?.dirty ? save() : undefined);
  flushers.add(flush);

  onDestroy(() => {
    flushers.delete(flush);
    clearTimeout(lintTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      if (app.settings.autoSave) save();
    }
    revealers.delete(path);
    debugRevealers.delete(revealPaused);
    editor?.dispose();
  });

  $effect(() => {
    editor?.updateOptions({ fontSize: app.fontSize });
    monaco.editor.setTheme(app.settings.theme === 'dark' ? 'pycode-dark' : 'pycode-light');
  });

  // Files changed by a script run: refresh this editor if it has no unsaved edits.
  $effect(() => {
    app.fileChanged;
    reloadIfClean(path);
  });
</script>

<div class="code-view">
  <div class="bar">
    <span class="crumbs">{relPath(path).split('/').join(' › ')}</span>
    <span class="grow"></span>
    {#if isMarkdown}
      <button class="btn ghost small" class:on={preview} onclick={() => ((preview = !preview), renderPreview())} title="Show the formatted text next to the editor"><Icon name="eye" size={13} /> Preview</button>
    {/if}
    {#if !app.split || app.split !== path}
      <button class="btn ghost small" onclick={() => app.openToSide(path)} title="Open this file in a second editor next to this one (Ctrl+\)"><Icon name="column" size={13} /></button>
    {/if}
    {#if isPython}
      <button class="btn ghost small" onclick={() => editor?.getAction('editor.action.formatDocument')?.run()} title="Format with Ruff (Shift+Alt+F)"><Icon name="format" size={13} /> Format</button>
      <button class="btn ghost small" onclick={debug} disabled={app.status !== 'ready' || app.busy} title="Run step by step. Click left of a line number (or press F9) to add a breakpoint."><Icon name="bug" size={13} /> Debug</button>
      <button class="btn primary small" onclick={run} disabled={app.status !== 'ready'} title="Save and run in the terminal (F5)"><Icon name="play" size={12} /> Run</button>
    {/if}
  </div>
  {#if loadError}
    <div class="error">Could not open {relPath(path)}: {loadError}</div>
  {/if}
  <div class="split">
    <div class="editor" bind:this={host}></div>
    {#if preview}<div class="preview markdown">{@html previewHtml}</div>{/if}
  </div>
</div>

<style>
  .code-view {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    min-height: 34px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
  }
  .crumbs {
    font-size: 12.5px;
    color: var(--text-dim);
  }
  .grow {
    flex: 1;
  }
  .split {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .editor {
    flex: 1;
    min-width: 0;
  }
  .preview {
    flex: 1;
    min-width: 0;
    overflow: auto;
    padding: 16px 28px;
    border-left: 1px solid var(--border);
    font-size: 14.5px;
    line-height: 1.6;
  }
  .preview :global(pre),
  .preview :global(code) {
    font-family: var(--mono);
    background: var(--input-bg);
    border-radius: 4px;
  }
  .preview :global(pre) {
    padding: 10px 12px;
    overflow: auto;
  }
  .preview :global(table) {
    border-collapse: collapse;
  }
  .preview :global(th),
  .preview :global(td) {
    border: 1px solid var(--border);
    padding: 4px 10px;
  }
  .on {
    color: var(--accent) !important;
  }
  .error {
    padding: 16px;
    color: var(--danger);
  }
</style>
