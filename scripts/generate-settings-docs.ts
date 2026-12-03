import { writeFileSync } from 'node:fs';
import { settingsReference } from '../src/settings/docs.js';

// A test fails when the committed file differs from this output.
const OUTPUT = 'docs/admin/settings.md';

writeFileSync(OUTPUT, settingsReference());
console.log(`Wrote ${OUTPUT}`);
