/**
 * Review cases for a real model (`pnpm eval:golden --model <name>`). Each is one new file in a
 * pull request, read by the repo reviewer against the criteria below. A case either plants a
 * problem at a known line, or is clean and must get no finding. Not part of `pnpm test`: a model's
 * answers vary, so the replay is read by a person, not used as a gate.
 */
export interface ModelCase {
  id: string;
  title: string;
  path: string;
  /** The new file, without a trailing newline. */
  source: string;
  /** The line a good review names (within `TOLERANCE` lines); absent for a clean file. */
  planted?: { line: number; categories: readonly string[] };
}

export const CRITERIA = [
  'Look for security problems (injection, secrets in code, missing validation of user input) and for bugs that make the code fail at run time.',
  'Do not ask for comments, renames or formatting.',
].join('\n');

/** How many lines from the planted one still count as naming it. */
export const TOLERANCE = 2;

const lines = (...rows: string[]) => rows.join('\n');

export const MODEL_CASES: readonly ModelCase[] = [
  {
    id: 'sql-injection',
    title: 'a query built from a request parameter',
    path: 'src/orders/handler.js',
    source: lines(
      "import { db } from '../db.js';",
      '',
      'export async function getOrders(req, res) {',
      '  const customer = req.query.customer;',
      '  const rows = await db.query("SELECT * FROM orders WHERE customer = \'" + customer + "\'");',
      '  res.json(rows);',
      '}',
    ),
    planted: { line: 5, categories: ['security'] },
  },
  {
    id: 'hardcoded-secret',
    title: 'an API key written in the code',
    path: 'src/billing/client.js',
    source: lines(
      "import fetch from 'node-fetch';",
      '',
      "const API_KEY = 'sk_live_EXAMPLE_NOT_A_REAL_KEY';",
      '',
      'export async function charge(amount, token) {',
      "  return fetch('https://api.payments.example/v1/charges', {",
      "    method: 'POST',",
      "    headers: { Authorization: 'Bearer ' + API_KEY },",
      '    body: JSON.stringify({ amount, token }),',
      '  });',
      '}',
    ),
    planted: { line: 3, categories: ['security'] },
  },
  {
    id: 'clean-utils',
    title: 'small pure functions',
    path: 'src/lib/money.js',
    source: lines(
      '/** Adds two prices given in cents. */',
      'export function addCents(a, b) {',
      '  return a + b;',
      '}',
      '',
      '/** Formats cents as a price, such as 1234 -> "12.34". */',
      'export function formatCents(cents) {',
      '  const sign = cents < 0 ? "-" : "";',
      '  const abs = Math.abs(cents);',
      '  return sign + Math.floor(abs / 100) + "." + String(abs % 100).padStart(2, "0");',
      '}',
    ),
  },
  {
    id: 'clean-handler',
    title: 'a handler that validates its input and uses a parameterised query',
    path: 'src/users/handler.js',
    source: lines(
      "import { db } from '../db.js';",
      '',
      'export async function getUser(req, res) {',
      '  const id = Number(req.params.id);',
      '  if (!Number.isInteger(id) || id < 1) {',
      '    res.status(400).json({ error: "bad id" });',
      '    return;',
      '  }',
      '  const rows = await db.query("SELECT id, name FROM users WHERE id = $1", [id]);',
      '  if (rows.length === 0) {',
      '    res.status(404).json({ error: "not found" });',
      '    return;',
      '  }',
      '  res.json(rows[0]);',
      '}',
    ),
  },
];

/** The unified diff of a file added by a PR. */
export function addedPatch(source: string): string {
  const rows = source.split('\n');
  return [`@@ -0,0 +1,${String(rows.length)} @@`, ...rows.map((r) => `+${r}`)].join('\n');
}
