import type { FileClassRule } from '../../contracts/file-class.js';

/** JavaScript and TypeScript conventions for Jest, Vitest, Storybook, Cypress and Playwright. */
export const JS_FILE_CLASSES: readonly FileClassRule[] = [
  { fileClass: 'test', pattern: /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/ },
  { fileClass: 'test', pattern: /(?:^|\/)__tests__\// },
  { fileClass: 'story', pattern: /(?:^|\/)[^/]+\.stories\.[^/]+$/ },
  { fileClass: 'e2e', pattern: /(?:^|\/)cypress\// },
  { fileClass: 'e2e', pattern: /(?:^|\/)[^/]+\.cy\.[^/]+$/ },
  { fileClass: 'e2e', pattern: /(?:^|\/)(?:e2e|playwright)\// },
];
