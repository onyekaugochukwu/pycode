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

type SampleCell = { type: 'code' | 'markdown'; source: string; check?: string; hint?: string };

function notebook(cells: SampleCell[]): string {
  return JSON.stringify(
    {
      cells: cells.map((c, i) => ({
        cell_type: c.type,
        id: `cell${i + 1}`,
        metadata: c.check ? { pycode: { exercise: { check: c.check, ...(c.hint ? { hint: c.hint } : {}) } } } : {},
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
    {
      type: 'markdown',
      source: `## Try it yourself

Each exercise has a **Check** button: write your answer in the cell, then press Check.

**Exercise 1.** Which payment method is used most? Store its name in a variable called \`top_method\`. (The data is in \`../data/payments.csv\`.)`,
    },
    {
      type: 'code',
      source: `payments = pd.read_csv("../data/payments.csv")\n\ntop_method = ...\ntop_method`,
      hint: 'Use `value_counts()` on the `method` column, then `.idxmax()` (or `.index[0]`) to get the most common one.',
      check: `_expected = pd.read_csv("../data/payments.csv")["method"].value_counts().idxmax()
assert top_method is not ..., "Replace the ... with your answer."
assert isinstance(top_method, str), f"top_method should be the method's name (text), but it's a {type(top_method).__name__}."
assert top_method == _expected, f"\`{top_method}\` isn't the most used payment method. Count how often each method appears."
`,
    },
    {
      type: 'markdown',
      source: `**Exercise 2.** What is the average delivery fee per state? Orders are in \`orders.csv\`; each customer's state is in \`customers.csv\`. Store the result in \`fee_by_state\`: one average per state.`,
    },
    {
      type: 'code',
      source: `orders = pd.read_csv("../data/orders.csv")\n\nfee_by_state = ...\nfee_by_state`,
      hint: 'Merge `orders` with `customers[["customer_id", "state"]]` on `customer_id`, then `groupby("state")["delivery_fee"].mean()`.',
      check: `_o = pd.read_csv("../data/orders.csv").merge(pd.read_csv("../data/customers.csv")[["customer_id", "state"]], on="customer_id")
_expected = _o.groupby("state")["delivery_fee"].mean()
assert fee_by_state is not ..., "Replace the ... with your answer."
assert hasattr(fee_by_state, "index") and hasattr(fee_by_state, "sort_index"), "fee_by_state should be a pandas Series: one average per state."
assert set(fee_by_state.index) == set(_expected.index), f"fee_by_state should have one row for each of the {len(_expected)} states."
assert ((fee_by_state.sort_index() - _expected.sort_index()).abs() < 0.01).all(), "The averages don't match yet. Did you use mean() on delivery_fee?"
`,
    },
  ]);

  files['notebooks/02_sql_with_duckdb.ipynb'] = notebook([
    {
      type: 'markdown',
      source: `# SQL in a notebook

Start a cell with **%%sql** to write SQL instead of Python. It runs on DuckDB, right here in your browser:

- query CSV and Parquet files by putting their path in quotes, and
- query any pandas or Polars DataFrame in this notebook by its variable name.

Write \`%%sql name\` to also store the result in a variable.`,
    },
    { type: 'code', source: `%%sql\nSELECT state, COUNT(*) AS customers\nFROM '../data/customers.csv'\nGROUP BY state\nORDER BY customers DESC\nLIMIT 5` },
    { type: 'markdown', source: `Mix Python and SQL: load a DataFrame in Python, then query it by name.` },
    { type: 'code', source: `import pandas as pd\n\nproducts = pd.read_csv("../data/products.csv")\nproducts.head(3)` },
    {
      type: 'code',
      source: `%%sql by_category\nSELECT category, COUNT(*) AS products, ROUND(AVG(unit_price)) AS avg_price\nFROM products\nGROUP BY category\nORDER BY avg_price DESC`,
    },
    { type: 'code', source: `# The result of the cell above is now a pandas DataFrame\nby_category.plot(kind="bar", x="category", y="avg_price", legend=False, title="Average price by category")` },
    {
      type: 'markdown',
      source: `**Exercise.** Write a \`%%sql top_customers\` cell that lists the 5 customers who placed the most orders, with columns \`customer_id\` and \`orders\`, most orders first.`,
    },
    {
      type: 'code',
      source: `%%sql top_customers\n-- your query here\n`,
      hint: 'Use `FROM \'../data/orders.csv\'`, `GROUP BY customer_id`, `COUNT(*) AS orders`, `ORDER BY orders DESC` and `LIMIT 5`.',
      check: `import pandas as _pd
_o = _pd.read_csv("../data/orders.csv")
_expected = _o.groupby("customer_id").size().sort_values(ascending=False)
assert list(top_customers.columns)[:2] == ["customer_id", "orders"], f"Name the columns customer_id and orders (you have: {', '.join(map(str, top_customers.columns))})."
assert len(top_customers) == 5, f"List exactly 5 customers (you have {len(top_customers)}). Use LIMIT 5."
assert list(top_customers["orders"]) == list(_expected.head(5)), "The order counts aren't the top 5 yet. Did you sort with ORDER BY orders DESC?"
`,
    },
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
