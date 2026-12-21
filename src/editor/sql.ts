// Completions for %%sql notebook cells: SQL keywords, common DuckDB functions,
// and the notebook's DataFrames (as tables) with their columns.
import { monaco } from './setup';
import { python } from '../python/client';

const KEYWORDS = `SELECT FROM WHERE GROUP BY ORDER HAVING LIMIT OFFSET JOIN LEFT RIGHT INNER OUTER FULL CROSS ON USING AS DISTINCT AND OR NOT IN IS NULL LIKE ILIKE BETWEEN CASE WHEN THEN ELSE END WITH UNION ALL EXCEPT INTERSECT INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE VIEW DROP ALTER ADD COLUMN PRIMARY KEY REFERENCES ASC DESC OVER PARTITION QUALIFY PIVOT UNPIVOT DESCRIBE SUMMARIZE EXPLAIN COPY TO TRUE FALSE`.split(' ');
const FUNCTIONS = `count sum avg min max round abs coalesce nullif cast strftime date_trunc date_part year month day extract lower upper trim length substr replace concat string_agg list regexp_matches row_number rank dense_rank lag lead first last median mode quantile_cont stddev corr read_csv read_csv_auto read_parquet read_json_auto`.split(' ');

export function registerSqlCompletions() {
  monaco.languages.registerCompletionItemProvider('sql', {
    triggerCharacters: ['.', ' '],
    async provideCompletionItems(model, position) {
      if (model.uri.scheme !== 'cell') return { suggestions: [] };
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      let schema: Record<string, string[]> = {};
      try {
        schema = await python.call('sqlSchema', model.uri.path);
      } catch {
        /* Python busy or not started */
      }
      const K = monaco.languages.CompletionItemKind;
      const before = model.getValueInRange(new monaco.Range(position.lineNumber, 1, position.lineNumber, word.startColumn));
      const dotted = /(\w+)\.$/.exec(before);
      if (dotted && schema[dotted[1]]) {
        return { suggestions: schema[dotted[1]].map((c) => ({ label: c, kind: K.Field, insertText: /^\w+$/.test(c) ? c : `"${c}"`, range })) };
      }
      const upper = word.word === word.word.toUpperCase() && word.word.length > 0;
      const suggestions: monaco.languages.CompletionItem[] = [
        ...Object.entries(schema).map(([t, cols]) => ({ label: t, kind: K.Class, detail: `table · ${cols.length} columns`, documentation: cols.join(', '), insertText: t, range, sortText: '0' + t })),
        ...[...new Set(Object.values(schema).flat())].map((c) => ({ label: c, kind: K.Field, detail: 'column', insertText: /^\w+$/.test(c) ? c : `"${c}"`, range, sortText: '1' + c })),
        ...KEYWORDS.map((k) => ({ label: upper ? k : k.toLowerCase(), kind: K.Keyword, insertText: upper ? k : k.toLowerCase(), range, sortText: '2' + k })),
        ...FUNCTIONS.map((f) => ({ label: f, kind: K.Function, insertText: `${f}($0)`, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet, range, sortText: '3' + f })),
      ];
      return { suggestions };
    },
  });
}
