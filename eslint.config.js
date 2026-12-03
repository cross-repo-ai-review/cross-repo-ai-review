import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import packBoundaries from './eslint-rules/pack-boundaries.js';

export default defineConfig(
  globalIgnores(['dist/', 'coverage/', 'test/fixtures/']),
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // The hub logs through pino (src/lib/logger.ts), as structured JSON with a request id. Scripts
    // and tests print on purpose, so the rule covers src only.
    files: ['src/**/*.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    // Language packs stay self-contained; tests may reach into any pack.
    files: ['src/**/*.ts'],
    plugins: { crr: { rules: { 'pack-boundaries': packBoundaries } } },
    rules: { 'crr/pack-boundaries': 'error' },
  },
);
