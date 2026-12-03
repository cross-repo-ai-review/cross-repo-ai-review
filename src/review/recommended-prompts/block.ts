import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';

/** The four categories the repo reviewer already uses (`REPO_REVIEW_CATEGORIES`), in the order a prompt lists them. */
export const BLOCK_CATEGORIES = ['static', 'security', 'unit_test', 'integration'] as const;
export type BlockCategory = (typeof BLOCK_CATEGORIES)[number];

/**
 * A stack signal a block applies to: `language:python`, `framework:react` (the detected name, with no
 * version), `runtime:node`, `extractor:db-schema`, or `*` for every repo. A block applies when any of
 * its signals is present in any package of the repo.
 */
const signal = z.string().regex(/^(?:\*|(?:language|framework|runtime|extractor):[a-z0-9@/._-]+)$/);

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const blockFrontMatterSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
    version: z.number().int().min(1),
    updatedAt: date,
    appliesTo: z.array(signal).min(1),
    category: z.enum(BLOCK_CATEGORIES),
    /** Higher is kept first when the prompt has to be cut. */
    priority: z.number().int().min(0).max(100),
    /** Where the criteria come from, each with the day a person read the page. */
    sources: z
      .array(z.object({ url: z.url().startsWith('https://'), readAt: date }).strict())
      .min(1),
  })
  .strict();

export interface Block {
  id: string;
  version: number;
  updatedAt: string;
  appliesTo: readonly string[];
  category: BlockCategory;
  priority: number;
  sources: readonly { url: string; readAt: string }[];
  /** The criteria, as plain text: one line per criterion, each starting with "- ". */
  body: string;
}

export class BlockError extends AppError {
  constructor(file: string, message: string) {
    super('RECOMMENDED_PROMPT_BLOCK_INVALID', `${file}: ${message}`);
  }
}

const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/** Reads one block file: a YAML front matter between `---` lines, then the criteria. */
export function parseBlock(file: string, text: string): Block {
  const match = FRONT_MATTER.exec(text.replace(/\r\n/g, '\n'));
  if (match === null) throw new BlockError(file, 'it has no front matter between --- lines');
  let data: unknown;
  try {
    data = parseYaml(match[1] ?? '');
  } catch {
    throw new BlockError(file, 'its front matter is not valid YAML');
  }
  const parsed = blockFrontMatterSchema.safeParse(data);
  if (!parsed.success)
    throw new BlockError(
      file,
      parsed.error.issues
        .map((i) => `${i.path.join('.') || 'front matter'}: ${i.message}`)
        .join('; '),
    );
  const body = (match[2] ?? '').trim();
  if (body === '') throw new BlockError(file, 'it has no criteria');
  const expected = file.replace(/^.*\//, '').replace(/\.md$/, '');
  if (parsed.data.id !== expected)
    throw new BlockError(file, `its id ${parsed.data.id} must match the file name ${expected}`);
  return { ...parsed.data, body };
}
