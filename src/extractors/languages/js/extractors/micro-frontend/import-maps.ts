import path from 'node:path';
import { inPackage } from './package-files.js';
import type { JsSession } from '../../session.js';

const MAX_BYTES = 1024 * 1024;
const HTML = /\.(?:html?|ejs|hbs|njk)$/i;
const IMPORT_MAP_FILE = /(?:^|[-_.])import-?maps?(?:[-_.][\w-]+)?\.json$|\.importmap$/i;
const SCRIPT = /<script\b[^>]*\btype=["'](?:systemjs-)?importmap["'][^>]*>([\s\S]*?)<\/script>/gi;
const APPLICATION = /<application\b[^>]*\bname=["']([^"']+)["']/gi;

/** Where each module name is hosted, from import maps in HTML pages and `importmap.json` files. */
export async function importMapUrls(
  session: JsSession,
  packageDir: string,
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  for (const file of inPackage(session, packageDir)) {
    const base = path.posix.basename(file);
    const texts: string[] = [];
    if (IMPORT_MAP_FILE.test(base)) {
      const text = await session.reader.text(file, MAX_BYTES);
      if (text !== undefined) texts.push(text);
    } else if (HTML.test(base)) {
      const text = await session.reader.text(file, MAX_BYTES);
      if (text !== undefined) for (const match of text.matchAll(SCRIPT)) texts.push(match[1] ?? '');
    }
    for (const text of texts) {
      for (const [name, url] of importsOf(text)) if (!urls.has(name)) urls.set(name, url);
    }
  }
  return urls;
}

/** An application named in a `single-spa-layout` page: `<application name="@org/navbar">`. */
export interface LayoutApplication {
  name: string;
  file: string;
  line: number;
  snippet: string;
}

export async function layoutApplications(
  session: JsSession,
  packageDir: string,
): Promise<LayoutApplication[]> {
  const found: LayoutApplication[] = [];
  for (const file of inPackage(session, packageDir)) {
    if (!HTML.test(file)) continue;
    const text = await session.reader.text(file, MAX_BYTES);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    for (const match of text.matchAll(APPLICATION)) {
      const name = match[1];
      if (name === undefined) continue;
      const line = text.slice(0, match.index).split('\n').length;
      found.push({ name, file, line, snippet: (lines[line - 1] ?? '').trim().slice(0, 200) });
    }
  }
  return found;
}

function importsOf(text: string): [string, string][] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A template (`<%= … %>`) or a fragment: not a map we can read.
    return [];
  }
  const imports = (parsed as { imports?: unknown } | null)?.imports;
  if (typeof imports !== 'object' || imports === null || Array.isArray(imports)) return [];
  return Object.entries(imports).filter((e): e is [string, string] => typeof e[1] === 'string');
}
