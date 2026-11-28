// The starter workspace students see the first time they open pycode:
// a welcome script, a pandas notebook, a small testing example and the
// Naija Mart data (the same made-up online store as in dbify) as CSV files.
import store from './naija-mart.json';

function csv(columns: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [columns.join(','), ...rows.map((r) => r.map(cell).join(','))].join('\n') + '\n';
}

function notebook(cells: { type: 'code' | 'markdown'; source: string }[]): string {
  return JSON.stringify(
    {
      cells: cells.map((c, i) => ({
        cell_type: c.type,
        id: `cell${i + 1}`,
        metadata: {},
        source: c.source.split(/(?<=\n)/),
        ...(c.type === 'code' ? { execution_count: null, outputs: [] } : {}),
      })),
      metadata: {
        kernelspec: { name: 'python3', display_name: 'Python 3 (pycode)', language: 'python' },
        language_info: { name: 'python' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  );
}

export function sampleFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const t of (store as { tables: { name: string; columns: { name: string }[]; rows: unknown[][] }[] }).tables) {
    files[`data/${t.name}.csv`] = csv(t.columns.map((c) => c.name), t.rows);
  }

  files['welcome.py'] = `"""Welcome to pycode!

Press the Run button (or F5) to run this file. Its output appears in the
terminal below, where you can also type commands such as:

    python welcome.py
    ls
    pip list
"""

name = input("What is your name? ")
print(f"Hello, {name}! Let's count to five:")

for number in range(1, 6):
    print(number, "squared is", number**2)
`;

  files['notebooks/01_pandas_basics.ipynb'] = notebook([
    {
      type: 'markdown',
      source: `# Pandas basics with Naija Mart

Naija Mart is a made-up online store. Its data is in the \`data\` folder as CSV files.

Run a cell with **Shift+Enter**. Run them in order from the top.`,
    },
    { type: 'code', source: `import pandas as pd\n\ncustomers = pd.read_csv("../data/customers.csv")\ncustomers.head()` },
    { type: 'markdown', source: `How many customers live in each state?` },
    { type: 'code', source: `customers["state"].value_counts().head(10)` },
    { type: 'markdown', source: `Join order lines to products, then total the revenue per category.` },
    {
      type: 'code',
      source: `products = pd.read_csv("../data/products.csv")
items = pd.read_csv("../data/order_items.csv")

lines = items.merge(products[["product_id", "category"]], on="product_id")
lines["revenue"] = lines["quantity"] * lines["unit_price"]
revenue = lines.groupby("category")["revenue"].sum().sort_values()
revenue`,
    },
    { type: 'code', source: `import matplotlib.pyplot as plt\n\nrevenue.plot(kind="barh", title="Revenue by category (naira)")\nplt.tight_layout()\nplt.show()` },
    { type: 'markdown', source: `## Try it yourself\n\n1. Which payment method is used most? (Hint: \`data/payments.csv\`)\n2. What is the average order delivery fee per state?` },
    { type: 'code', source: `` },
  ]);

  files['examples/stats.py'] = `"""Small helper functions, used by test_stats.py."""


def mean(numbers):
    """Average of a list of numbers."""
    if not numbers:
        raise ValueError("mean() of an empty list")
    return sum(numbers) / len(numbers)


def median(numbers):
    """Middle value of a list of numbers."""
    ordered = sorted(numbers)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2
`;

  files['examples/test_stats.py'] = `"""Run these tests from the terminal with:  pytest examples"""
import pytest

from stats import mean, median


def test_mean():
    assert mean([2, 4, 6]) == 4


def test_median_odd():
    assert median([5, 1, 3]) == 3


def test_median_even():
    assert median([4, 1, 3, 2]) == 2.5


def test_mean_empty():
    with pytest.raises(ValueError):
        mean([])
`;

  files['examples/sales_report.py'] = `"""A script that uses command-line arguments.

Run it from the terminal:   python examples/sales_report.py Lagos
"""
import csv
import sys
from collections import Counter

state = sys.argv[1] if len(sys.argv) > 1 else "Lagos"

with open("data/customers.csv", newline="") as f:
    customers = [row for row in csv.DictReader(f) if row["state"] == state]

print(f"{len(customers)} customers in {state}")
cities = Counter(row["city"] for row in customers)
for city, count in cities.most_common():
    print(f"  {city:<15} {count}")
`;
  return files;
}
