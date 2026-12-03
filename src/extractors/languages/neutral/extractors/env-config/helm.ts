import { LineCounter, parseDocument } from 'yaml';
import type { EnvDefinition } from './dotenv.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const UPPER = /^[A-Z][A-Z0-9_]*$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Keys under which a chart's values keep environment variables, as a map or as a list of `{ name, value }`. */
const ENV_KEYS = new Set([
  'env',
  'envs',
  'environment',
  'extraEnv',
  'extraEnvs',
  'extraEnvVars',
  'envVars',
  'config',
  'configMap',
  'configmap',
  'settings',
  'data',
  'vars',
  'variables',
]);
const LIST_KEYS = new Set(['env', 'envs', 'extraEnv', 'extraEnvs', 'extraEnvVars', 'envVars']);

/**
 * The variables a Helm chart's values file defines. A map under `env`, `config` and the like whose
 * keys are written like variables (`PORT`, `ORDERS_URL`), and a list of `{ name, value }` under `env`
 * or `extraEnvVars`. The service is the component the values are under (`api` in `api.env`), or the
 * chart when they are at the top. A value taken from a Secret or a template has no value to keep.
 */
export function readHelmValues(text: string, chart: string): EnvDefinition[] | { problem: string } {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines });
  if (document.errors.length > 0)
    return {
      problem: `Could not parse the values file: ${document.errors[0]?.message ?? 'invalid'}`,
    };
  let data: unknown;
  try {
    data = document.toJS({ maxAliasCount: 100 });
  } catch {
    return { problem: 'Could not read the values file: too many aliases' };
  }
  const found: EnvDefinition[] = [];
  const lineOf = (path: (string | number)[]): number => {
    const node = document.getIn(path, true);
    const range = isObject(node) && 'range' in node ? (node.range as number[] | null) : null;
    return range?.[0] === undefined ? 1 : lines.linePos(range[0]).line;
  };
  const walk = (node: unknown, path: (string | number)[], depth: number): void => {
    if (depth > 6 || !isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const here = [...path, key];
      // The component is the first key under the top, unless the values are at the top.
      const service = typeof path[0] === 'string' && !ENV_KEYS.has(path[0]) ? path[0] : chart;
      if (ENV_KEYS.has(key) && isObject(value)) {
        const names = Object.keys(value);
        if (
          names.length > 0 &&
          names.every((n) => NAME.test(n)) &&
          names.some((n) => UPPER.test(n))
        )
          for (const name of names.sort()) {
            const raw = value[name];
            found.push({
              name,
              line: lineOf([...here, name]),
              raw: typeof raw === 'string' || typeof raw === 'number' ? String(raw) : undefined,
              service,
            });
          }
      } else if (LIST_KEYS.has(key) && Array.isArray(value)) {
        value.forEach((entry, i) => {
          if (!isObject(entry) || typeof entry['name'] !== 'string' || !NAME.test(entry['name']))
            return;
          const raw = entry['value'];
          found.push({
            name: entry['name'],
            line: lineOf([...here, i]),
            raw: typeof raw === 'string' || typeof raw === 'number' ? String(raw) : undefined,
            service,
          });
        });
      } else walk(value, here, depth + 1);
    }
  };
  walk(data, [], 0);
  return found;
}

/**
 * The variables a Helm template defines. A template is not YAML until it is rendered, so it is read
 * by its lines: `- name: ORDERS_URL` (a variable written in capitals) followed by a `value:`, and the
 * capitalised keys under `data:` of a ConfigMap. A value that is a template expression, and anything
 * in a Secret, has no value to keep.
 */
export function readHelmTemplate(text: string, chart: string): EnvDefinition[] {
  const found: EnvDefinition[] = [];
  const rows = text.split(/\r?\n/);
  const secret = /^kind:\s*Secret\b/m.test(text);
  const literal = (raw: string | undefined): string | undefined => {
    if (raw === undefined || raw.includes('{{')) return undefined;
    const value = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
    return value === '' ? undefined : value;
  };
  let dataIndent: number | undefined;
  rows.forEach((row, i) => {
    const entry = /^(\s*)-\s*name:\s*["']?([A-Z][A-Z0-9_]*)["']?\s*$/.exec(row);
    if (entry?.[2] !== undefined) {
      const indent = (entry[1] ?? '').length + 2;
      let raw: string | undefined;
      for (const next of rows.slice(i + 1, i + 4)) {
        const m = /^(\s*)(value|valueFrom):\s*(.*)$/.exec(next);
        if (m !== null && (m[1] ?? '').length === indent) {
          raw = m[2] === 'value' ? literal(m[3]) : undefined;
          break;
        }
      }
      found.push({ name: entry[2], line: i + 1, raw: secret ? undefined : raw, service: chart });
      return;
    }
    // `data:` of a ConfigMap or Secret, and the capitalised keys under it
    const data = /^(\s*)(?:data|stringData):\s*$/.exec(row);
    if (data !== null) {
      dataIndent = (data[1] ?? '').length;
      return;
    }
    if (dataIndent !== undefined) {
      const indent = (/^(\s*)/.exec(row)?.[1] ?? '').length;
      if (row.trim() !== '' && indent <= dataIndent) dataIndent = undefined;
      else {
        const key = /^\s+([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(row);
        if (key?.[1] !== undefined)
          found.push({
            name: key[1],
            line: i + 1,
            raw: secret ? undefined : literal(key[2]),
            service: chart,
          });
      }
    }
  });
  return found;
}
