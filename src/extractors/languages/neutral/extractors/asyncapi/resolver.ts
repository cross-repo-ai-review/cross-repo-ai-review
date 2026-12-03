import path from 'node:path';
import { parseDocument } from 'yaml';
import type { NeutralSession } from '../../session.js';
import type { RefResolver } from './schema.js';

export const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 40;

type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The value at a `#/a/b` pointer in a document. */
export function pointer(root: unknown, ref: string): unknown {
  let cur: unknown = root;
  for (const part of ref
    .replace(/^#\/?/, '')
    .split('/')
    .filter((p) => p !== '')) {
    cur = isObject(cur)
      ? cur[decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')]
      : undefined;
  }
  return cur;
}

/** A YAML or JSON file of the repo as data, or `undefined` when it cannot be read or parsed. */
export async function readData(session: NeutralSession, file: string): Promise<unknown> {
  const text = await session.reader.text(file, MAX_SPEC_BYTES);
  if (text === undefined) return undefined;
  try {
    const document = parseDocument(text);
    return document.errors.length > 0 ? undefined : document.toJS({ maxAliasCount: 100 });
  } catch {
    return undefined;
  }
}

/**
 * Resolves the `$ref`s of a document and of the repo files it points at, each file read once and
 * at most `MAX_FILES` of them. A reference to anything outside the repo (a URL) is not followed.
 * `read` lists every repo file it read, so the caller knows which schema files a document uses.
 */
export class FileResolver {
  readonly read = new Map<string, unknown>();

  constructor(
    private readonly session: NeutralSession,
    private readonly repoFiles: ReadonlySet<string>,
  ) {}

  /** A resolver for references written in `fileOf`, whose content is `root`. */
  for(fileOf: string, root: unknown): RefResolver {
    return {
      resolve: async (ref) => {
        const [target, fragment] = ref.split('#');
        if (target === undefined || target === '') {
          const value = pointer(root, `#${fragment ?? ''}`);
          return value === undefined
            ? undefined
            : { schema: value, resolver: this.for(fileOf, root) };
        }
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fileOf), target));
        if (!this.repoFiles.has(resolved)) return undefined;
        let content = this.read.get(resolved);
        if (!this.read.has(resolved)) {
          if (this.read.size >= MAX_FILES) return undefined;
          content = (await readData(this.session, resolved)) ?? null;
          this.read.set(resolved, content);
        }
        if (content === null || content === undefined) return undefined;
        const value =
          fragment === undefined || fragment === '' ? content : pointer(content, `#${fragment}`);
        return value === undefined
          ? undefined
          : { schema: value, resolver: this.for(resolved, content) };
      },
    };
  }
}
