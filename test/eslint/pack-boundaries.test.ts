import path from 'node:path';
import { RuleTester } from 'eslint';
import { describe, it } from 'vitest';
import rule from '../../eslint-rules/pack-boundaries.js';

// Run ESLint's rule tester inside Vitest.
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });
const file = (relative: string) => path.resolve(relative);
const inJsPack = file('src/extractors/languages/js/parse/example.ts');

tester.run('pack-boundaries', rule, {
  valid: [
    { filename: inJsPack, code: "import { x } from './resolve.js';" },
    { filename: inJsPack, code: "import { x } from '../static/values.js';" },
    { filename: inJsPack, code: "import { x } from '../../../contracts/sdk.js';" },
    { filename: inJsPack, code: "import path from 'node:path'; import ts from 'typescript';" },
    {
      filename: file('src/extractors/core/packs.ts'),
      code: "import { jsPack } from '../languages/js/pack.js';",
    },
    {
      filename: file('src/extractors/detect/detect.ts'),
      code: "import { x } from '../core/packs.js';",
    },
    {
      filename: file('test/anything.test.ts'),
      code: "import { jsPack } from '../src/extractors/languages/js/pack.js';",
    },
  ],
  invalid: [
    {
      filename: inJsPack,
      code: "import { pythonPack } from '../../python/pack.js';",
      errors: [{ messageId: 'leavesPack' }],
    },
    {
      filename: inJsPack,
      code: "import { AppError } from '../../../../lib/errors.js';",
      errors: [{ messageId: 'leavesPack' }],
    },
    {
      filename: inJsPack,
      code: "import { readFile } from 'node:fs/promises'; import cp from 'child_process';",
      errors: [{ messageId: 'forbiddenModule' }, { messageId: 'forbiddenModule' }],
    },
    {
      filename: inJsPack,
      code: "export * from '../../../core/registry.js'; const m = import('../../../detect/detect.js');",
      errors: [{ messageId: 'leavesPack' }, { messageId: 'leavesPack' }],
    },
    {
      filename: file('src/extractors/detect/detect.ts'),
      code: "import { jsPack } from '../languages/js/pack.js';",
      errors: [{ messageId: 'importsPack' }],
    },
  ],
});
