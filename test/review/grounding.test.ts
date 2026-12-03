import { describe, expect, it } from 'vitest';
import {
  importsAreKnown,
  isBalanced,
  isGroundedFix,
  overviewIsGrounded,
  symbolsOf,
} from '../../src/review/agent/grounding.js';

describe('symbolsOf', () => {
  it('takes the contract name after the hash and the fields the scan names', () => {
    expect(
      symbolsOf({ contractId: 'host:./ui#Button', reason: 'props Button: changed (loading).' }),
    ).toEqual(['Button', 'loading']);
  });
  it('has none for a contract that gives nothing usable, so nothing is dropped for it', () => {
    expect(symbolsOf({ reason: 'x' })).toEqual([]);
  });
});

describe('isBalanced', () => {
  it.each(['function f() { return [1, (2)]; }', 'a("(")', ''])('accepts %j', (code) => {
    expect(isBalanced(code)).toBe(true);
  });
  it.each(['function f() {', 'f(]', 'const s = "open', '}'])('refuses %j', (code) => {
    expect(isBalanced(code)).toBe(false);
  });
});

describe('importsAreKnown', () => {
  const shown = "import { Button } from './ui';";
  it('accepts a module the model was shown, and code with no import', () => {
    expect(importsAreKnown("import { Button } from './ui';", shown)).toBe(true);
    expect(importsAreKnown('<Button />', shown)).toBe(true);
  });
  it('refuses a module nobody showed it, in import or require', () => {
    expect(importsAreKnown("import x from 'invented';", shown)).toBe(false);
    expect(importsAreKnown("const x = require('invented');", shown)).toBe(false);
  });
});

describe('isGroundedFix', () => {
  const grounds = { shown: 'Button code', symbols: ['Button'] };
  it('keeps a whole fix about the change', () => {
    expect(isGroundedFix('<Button size="s" />', grounds)).toBe(true);
  });
  it('drops one that names no symbol of the change', () => {
    expect(isGroundedFix('<Card />', grounds)).toBe(false);
  });
  it('does not require a symbol when the change gave none', () => {
    expect(isGroundedFix('<Card />', { shown: '', symbols: [] })).toBe(true);
  });
});

describe('overviewIsGrounded', () => {
  const lines = ['- Button changed. 2 uses in 1 repo.'];
  it('accepts the numbers the scan gave, as digits or words', () => {
    expect(overviewIsGrounded('Two uses in one repo are affected.', lines)).toBe(true);
  });
  it('refuses a number it did not give', () => {
    expect(overviewIsGrounded('Three repos are affected.', lines)).toBe(false);
    expect(overviewIsGrounded('It hits 7 places.', lines)).toBe(false);
  });
});
