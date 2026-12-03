import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockError, parseBlock, type Block } from './block.js';

/** Where the blocks are: beside this file, in `src/` and, copied by `scripts/copy-assets.ts`, in `dist/`. */
export const BLOCKS_DIR = fileURLToPath(new URL('./blocks/', import.meta.url));

/**
 * Every block of a folder, in id order. The blocks ship with the hub and are reviewed in pull
 * requests, so a block that does not parse stops the load with the file's name: it is a bug of
 * the release, never something to skip quietly.
 */
export async function loadBlocks(dir: string = BLOCKS_DIR): Promise<Block[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  const blocks: Block[] = [];
  for (const file of files)
    blocks.push(parseBlock(file, await readFile(path.join(dir, file), 'utf8')));
  const seen = new Set<string>();
  for (const block of blocks) {
    if (seen.has(block.id)) throw new BlockError(`${block.id}.md`, 'its id is used twice');
    seen.add(block.id);
  }
  return blocks;
}
