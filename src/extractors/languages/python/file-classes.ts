import type { FileClassRule } from '../../contracts/file-class.js';

/** pytest's default discovery: `test_*.py` and `*_test.py`. */
export const PYTHON_FILE_CLASSES: readonly FileClassRule[] = [
  { fileClass: 'test', pattern: /(?:^|\/)test_[^/]+\.py$/ },
  { fileClass: 'test', pattern: /(?:^|\/)[^/]+_test\.py$/ },
];
