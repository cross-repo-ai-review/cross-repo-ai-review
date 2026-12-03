import { writeFileSync } from 'node:fs';
import { buildOpenApiDocument } from '../src/api/openapi.js';

// CI regenerates this file and fails if it differs from the committed copy.
const OUTPUT = 'openapi.json';

writeFileSync(OUTPUT, `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`);
console.log(`Wrote ${OUTPUT}`);
