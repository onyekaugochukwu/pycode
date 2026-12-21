// Monaco (VS Code's editor) set up for pycode: themes matching dbify,
// IntelliSense from Jedi running in the Python worker, and Ruff (compiled
// to WebAssembly) for lint squiggles and formatting.
import * as monaco from './monaco';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker&inline';
import initRuff, { Workspace, PositionEncoding, type Diagnostic } from '@astral-sh/ruff-wasm-web';
import { python } from '../python/client';
import { getAsset } from '../lib/assets';

export { monaco };

(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() };

monaco.editor.defineTheme('pycode-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'keyword', foreground: 'c792ea', fontStyle: 'bold' },
    { token: 'string', foreground: 'c3e88d' },
    { token: 'number', foreground: 'f78c6c' },
    { token: 'comment', foreground: '6b7689', fontStyle: 'italic' },
    { token: 'type', foreground: 'ffcb6b' },
    { token: 'delimiter', foreground: '89ddff' },
  ],
  colors: {
    'editor.background': '#1b1f27',
    'editor.lineHighlightBackground': '#222733',
    'editor.selectionBackground': '#2f4a73',
    'editorCursor.foreground': '#4f9cf7',
    'editorLineNumber.foreground': '#4b5466',
    'editorLineNumber.activeForeground': '#a3abba',
    'editorWidget.background': '#20242d',
    'editorSuggestWidget.background': '#20242d',
    'editorSuggestWidget.selectedBackground': '#2f4a73',
    'editorHoverWidget.background': '#20242d',
    'editorGutter.background': '#1b1f27',
  },
});
monaco.editor.defineTheme('pycode-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'keyword', foreground: '7c3aed', fontStyle: 'bold' },
    { token: 'string', foreground: '15803d' },
    { token: 'number', foreground: 'c2410c' },
    { token: 'comment', foreground: '8a94a6', fontStyle: 'italic' },
  ],
  colors: { 'editor.background': '#ffffff', 'editor.lineHighlightBackground': '#f3f6fb', 'editorCursor.foreground': '#2f7fe0' },
});

/** Notebook cells use URIs like cell:/workspace/x.ipynb?id; scripts use file:///workspace/x.py. */
function context(model: monaco.editor.ITextModel): { path?: string; nb?: string } {
  const u = model.uri;
  return u.scheme === 'cell' ? { nb: u.path } : { path: u.path };
}

/** Set by the app: IntelliSense pauses while Python is running code. */
export const editorState = { busy: false };

const KIND: Record<string, monaco.languages.CompletionItemKind> = {
  module: monaco.languages.CompletionItemKind.Module,
  class: monaco.languages.CompletionItemKind.Class,
  instance: monaco.languages.CompletionItemKind.Variable,
  function: monaco.languages.CompletionItemKind.Function,
  param: monaco.languages.CompletionItemKind.Variable,
  path: monaco.languages.CompletionItemKind.File,
  keyword: monaco.languages.CompletionItemKind.Keyword,
  property: monaco.languages.CompletionItemKind.Property,
  statement: monaco.languages.CompletionItemKind.Variable,
};

let jediReady: Promise<void> | null = null;
const ensureJedi = () => (jediReady ??= python.ready.then(() => python.call('ensureJedi')).catch((e) => ((jediReady = null), Promise.reject(e))));

monaco.languages.registerCompletionItemProvider('python', {
  triggerCharacters: ['.', '"', "'", '/'],
  async provideCompletionItems(model, position) {
    if (editorState.busy) return { suggestions: [] };
    await ensureJedi();
    const { path, nb } = context(model);
    const items: { label: string; kind: string; insert: string; detail: string }[] = await python.call('complete', model.getValue(), position.lineNumber, position.column - 1, path, nb);
    const word = model.getWordUntilPosition(position);
    const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
    return {
      suggestions: items.map((c, i) => ({
        label: c.label,
        kind: KIND[c.kind] ?? monaco.languages.CompletionItemKind.Text,
        insertText: c.insert,
        detail: c.detail,
        range,
        sortText: String(i).padStart(4, '0'),
        // Jedi's index, to fetch the docs lazily.
        _i: i,
      })) as monaco.languages.CompletionItem[],
    };
  },
  async resolveCompletionItem(item) {
    if (editorState.busy) return item;
    const d: { signature: string; doc: string } = await python.call('completionDoc', (item as any)._i);
    if (d.signature) item.detail = d.signature;
    if (d.doc) item.documentation = { value: '```text\n' + d.doc + '\n```' };
    return item;
  },
});

monaco.languages.registerHoverProvider('python', {
  async provideHover(model, position) {
    if (editorState.busy) return null;
    await ensureJedi();
    const { path, nb } = context(model);
    const h = await python.call('hover', model.getValue(), position.lineNumber, position.column - 1, path, nb);
    if (!h) return null;
    const contents: monaco.IMarkdownString[] = [];
    if (h.signature) contents.push({ value: '```python\n' + h.signature + '\n```' });
    else contents.push({ value: `**${h.name}** _(${h.kind})_` });
    if (h.doc) contents.push({ value: '```text\n' + h.doc + '\n```' });
    return { contents };
  },
});

monaco.languages.registerSignatureHelpProvider('python', {
  signatureHelpTriggerCharacters: ['(', ','],
  signatureHelpRetriggerCharacters: [','],
  async provideSignatureHelp(model, position) {
    if (editorState.busy) return null;
    await ensureJedi();
    const { path, nb } = context(model);
    const sigs: { label: string; params: string[]; index: number | null; doc: string }[] = await python.call('signatures', model.getValue(), position.lineNumber, position.column - 1, path, nb);
    if (!sigs.length) return null;
    return {
      value: {
        signatures: sigs.map((s) => ({ label: s.label, parameters: s.params.map((p) => ({ label: p })), documentation: s.doc ? { value: '```text\n' + s.doc + '\n```' } : undefined })),
        activeSignature: 0,
        activeParameter: sigs[0].index ?? 0,
      },
      dispose() {},
    };
  },
});

/** Opens a file in pycode when "Go to definition" points at another workspace file. */
export const navigation: { open: (path: string, line: number, col: number) => void; notify?: (text: string) => void } = { open: () => {} };

monaco.languages.registerDefinitionProvider('python', {
  async provideDefinition(model, position) {
    if (editorState.busy) return null;
    await ensureJedi();
    const { path, nb } = context(model);
    const d = await python.call('definition', model.getValue(), position.lineNumber, position.column - 1, path, nb);
    if (!d) return null;
    const uri = d.path === path || !d.path ? model.uri : monaco.Uri.file(d.path);
    if (uri !== model.uri && !monaco.editor.getModel(uri)) navigation.open(d.path, d.line, d.column + 1);
    return { uri, range: new monaco.Range(d.line, d.column + 1, d.line, d.column + 1) };
  },
});

/* ---------------- Ruff: lint and format ---------------- */

let ruff: Promise<{ script: Workspace; cell: Workspace }> | null = null;
function loadRuff() {
  return (ruff ??= (async () => {
    await initRuff({ module_or_path: await getAsset('ruff/ruff_wasm_bg.wasm') });
    const base = { 'line-length': 100, lint: { select: ['E4', 'E7', 'E9', 'F', 'B', 'W6'] } };
    return {
      script: new Workspace(base, PositionEncoding.Utf16),
      // Notebook cells see names defined in earlier cells, so don't flag those.
      cell: new Workspace({ ...base, lint: { ...base.lint, ignore: ['F821', 'F401', 'F811', 'E402', 'B018', 'F704'] } }, PositionEncoding.Utf16),
    };
  })());
}

const lastDiagnostics = new WeakMap<monaco.editor.ITextModel, Diagnostic[]>();

const fixEdits = (d: Diagnostic) =>
  (d.fix?.edits ?? []).map((e) => ({
    range: new monaco.Range(e.location.row, e.location.column, e.end_location.row, e.end_location.column),
    text: e.content ?? '',
  }));

/** Ruff's quick fixes in the lightbulb menu (Ctrl+.), plus "Fix all". */
monaco.languages.registerCodeActionProvider('python', {
  provideCodeActions(model, range) {
    const diags = (lastDiagnostics.get(model) ?? []).filter((d) => d.fix?.edits.length);
    const here = diags.filter((d) => new monaco.Range(d.start_location.row, d.start_location.column, d.end_location.row, d.end_location.column).intersectRanges(range));
    const versionId = model.getVersionId();
    const action = (title: string, list: Diagnostic[], preferred = false): monaco.languages.CodeAction => {
      // Apply non-overlapping edits only (Ruff's fixes are independent).
      const edits: { range: monaco.Range; text: string }[] = [];
      for (const d of list) {
        const e = fixEdits(d);
        if (e.some((x) => edits.some((y) => x.range.intersectRanges(y.range)))) continue;
        edits.push(...e);
      }
      return {
        title,
        kind: 'quickfix',
        isPreferred: preferred,
        diagnostics: [],
        edit: { edits: edits.map((textEdit) => ({ resource: model.uri, textEdit, versionId })) },
      };
    };
    const actions = here.map((d) => action(`${d.fix?.message ?? 'Fix'} (${d.code})`, [d], true));
    if (diags.length > 1) actions.push(action(`Fix all ${diags.length} auto-fixable problems (Ruff)`, diags));
    return { actions, dispose() {} };
  },
});

/** F2: rename a variable or function everywhere (Jedi). */
monaco.languages.registerRenameProvider('python', {
  async provideRenameEdits(model, position, newName) {
    const { path, nb } = context(model);
    await ensureJedi();
    const r = await python.call('renameSymbol', model.getValue(), position.lineNumber, position.column - 1, newName, path, nb);
    if (r.error) return { edits: [], rejectReason: r.error };
    const edits: monaco.languages.IWorkspaceTextEdit[] = [];
    let others = 0;
    for (const [file, code] of Object.entries(r.files as Record<string, string>)) {
      const target = !file || file === path ? model : monaco.editor.getModel(monaco.Uri.file(file));
      if (target) {
        edits.push({ resource: target.uri, textEdit: { range: target.getFullModelRange(), text: code }, versionId: target.getVersionId() });
      } else {
        await python.call('write', file, code, { history: true });
        others++;
      }
    }
    if (others) navigation.notify?.(`Also renamed in ${others} other file${others === 1 ? '' : 's'}.`);
    return { edits };
  },
});

export interface Problem {
  line: number;
  column: number;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export async function lint(model: monaco.editor.ITextModel): Promise<Problem[]> {
  if (model.getLanguageId() !== 'python') return [];
  const ws = await loadRuff();
  let diags: Diagnostic[] = [];
  try {
    // Notebook magics (%pip, !pip, %time…) aren't Python: lint them as `pass`.
    const text = model.uri.scheme === 'cell' ? model.getValue().replace(/^(\s*)[%!].*$/gm, '$1pass') : model.getValue();
    diags = (model.uri.scheme === 'cell' ? ws.cell : ws.script).check(text);
    lastDiagnostics.set(model, diags);
  } catch {
    return [];
  }
  const markers: monaco.editor.IMarkerData[] = diags.map((d) => {
    const error = !d.code || /^E9|^F82|^F6/.test(d.code);
    return {
      startLineNumber: d.start_location.row,
      startColumn: d.start_location.column,
      endLineNumber: d.end_location.row,
      endColumn: d.end_location.column,
      message: d.message,
      code: d.code ?? 'syntax',
      source: 'Ruff',
      severity: error ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
      tags: d.tags?.includes('unnecessary') ? [monaco.MarkerTag.Unnecessary] : undefined,
    };
  });
  monaco.editor.setModelMarkers(model, 'ruff', markers);
  return markers.map((m) => ({ line: m.startLineNumber, column: m.startColumn, code: String(m.code), message: m.message, severity: m.severity === monaco.MarkerSeverity.Error ? 'error' : 'warning' }));
}

export async function formatPython(code: string): Promise<string> {
  const ws = await loadRuff();
  return ws.script.format(code);
}

monaco.languages.registerDocumentFormattingEditProvider('python', {
  async provideDocumentFormattingEdits(model) {
    try {
      const text = await formatPython(model.getValue());
      return [{ range: model.getFullModelRange(), text }];
    } catch {
      return [];
    }
  },
});

export function languageFor(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return ({ py: 'python', pyw: 'python', md: 'markdown', cfg: 'ini', ini: 'ini', toml: 'ini', sh: 'shell', yml: 'yaml', yaml: 'yaml' } as Record<string, string>)[ext] ?? 'plaintext';
}
