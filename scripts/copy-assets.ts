// The build (`tsc`) writes only the code. Files the code reads at run time (the Python sidecar's
// script) are copied beside it, to the same place under `dist/`.
import { cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const ASSETS = [
  'src/extractors/toolchains/python/parse_server.py',
  // The criteria blocks of the recommended review prompts (a folder of Markdown files).
  'src/review/recommended-prompts/blocks',
];

for (const asset of ASSETS) {
  const target = join('dist', asset.slice('src/'.length));
  await mkdir(dirname(target), { recursive: true });
  await cp(asset, target, { recursive: true });
  console.log(`copied ${asset} to ${target}`);
}
