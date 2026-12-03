import { readFileSync } from 'node:fs';
import { buildOpenApiDocument } from '../src/api/openapi.js';
import { checkRelease } from './lib/release.js';

// Run by the release workflow before openapi.json is attached to a release:
//   pnpm release:check v0.1.0
const tag = process.argv[2];
if (tag === undefined) {
  console.error('usage: release:check <tag>');
  process.exit(2);
}

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
const result = checkRelease({
  tag,
  packageVersion: version,
  committedSpec: readFileSync('openapi.json', 'utf8'),
  generatedSpec: `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`,
});

if (result.problems.length > 0) {
  for (const problem of result.problems) console.error(`error: ${problem}`);
  process.exit(1);
}
console.log(
  `${tag} is ready: API ${result.apiVersion ?? 'unknown'}, ${result.prerelease ? 'pre-release' : 'release'}`,
);
