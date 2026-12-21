<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { monaco, lint } from '../editor/setup';
  import { app } from '../state.svelte';

  let {
    model,
    language,
    onRun,
    onFocus,
    autofocus = false,
  }: {
    model: monaco.editor.ITextModel;
    language: 'python' | 'markdown';
    onRun: (how: 'stay' | 'next' | 'insert') => void;
    onFocus?: () => void;
    autofocus?: boolean;
  } = $props();

  let host: HTMLDivElement;
  let editor: monaco.editor.IStandaloneCodeEditor | undefined;
  let height = $state(40);
  let lintTimer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    editor = monaco.editor.create(host, {
      model,
      theme: app.settings.theme === 'dark' ? 'pycode-dark' : 'pycode-light',
      fontSize: app.fontSize,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'SF Mono', Menlo, monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbers: language === 'python' ? 'on' : 'off',
      lineNumbersMinChars: 3,
      folding: false,
      glyphMargin: false,
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      renderLineHighlight: 'none',
      scrollbar: { vertical: 'hidden', alwaysConsumeMouseWheel: false, horizontalScrollbarSize: 6 },
      wordWrap: language === 'markdown' ? 'on' : 'off',
      tabSize: 4,
      automaticLayout: true,
      padding: { top: 8, bottom: 8 },
      quickSuggestions: language === 'python' ? { other: true, comments: false, strings: false } : false,
      fixedOverflowWidgets: true,
    });
    const update = () => (height = Math.max(40, editor!.getContentHeight()));
    editor.onDidContentSizeChange(update);
    update();
    editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => onRun('next'));
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => onRun('stay'));
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Enter, () => onRun('insert'));
    editor.onDidFocusEditorText(() => onFocus?.());
    editor.onDidChangeCursorPosition((e) => (app.cursor = { line: e.position.lineNumber, column: e.position.column }));
    if (language === 'python') {
      editor.onDidChangeModelContent(() => {
        clearTimeout(lintTimer);
        lintTimer = setTimeout(() => lint(model), 400);
      });
      lint(model);
    }
    if (autofocus) editor.focus();
  });

  $effect(() => {
    const size = app.fontSize;
    editor?.updateOptions({ fontSize: size });
  });

  onDestroy(() => {
    clearTimeout(lintTimer);
    editor?.dispose();
  });

  export function focus() {
    editor?.focus();
  }
</script>

<div class="cell-editor" bind:this={host} style="height:{height}px"></div>

<style>
  .cell-editor {
    width: 100%;
    border-radius: 6px;
    overflow: hidden;
  }
</style>
