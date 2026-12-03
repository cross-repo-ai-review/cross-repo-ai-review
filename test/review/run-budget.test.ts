import { describe, expect, it } from 'vitest';
import { RunBudget } from '../../src/review/agent/budget.js';

describe('the token budget of a run', () => {
  it('lets spending go on while it fits, counts what was really spent, and then refuses', () => {
    const budget = new RunBudget(1_000);
    expect(budget.reserve(600)).toBe(true);
    budget.settle(600, 100);
    expect(budget.spent).toBe(100);
    expect(budget.reserve(900)).toBe(true);
    budget.settle(900, 900);
    expect(budget.reserve(1)).toBe(false);
    expect(budget.stopped).toBe(true);
    expect(budget.spent).toBe(1_000);
  });

  it('holds a reservation until it is settled, so calls side by side cannot pass the limit together', () => {
    const budget = new RunBudget(1_000);
    expect(budget.reserve(600)).toBe(true);
    expect(budget.reserve(600)).toBe(false);
    budget.settle(600, 50);
    expect(budget.reserve(600)).toBe(true);
  });

  it('is not stopped until a call was refused, and a fit exactly at the limit is allowed', () => {
    const budget = new RunBudget(1_000);
    expect(budget.stopped).toBe(false);
    expect(budget.reserve(1_000)).toBe(true);
    expect(budget.stopped).toBe(false);
  });

  it('counts the spending of a call that cost more than it was held for', () => {
    const budget = new RunBudget(1_000);
    budget.reserve(100);
    budget.settle(100, 5_000);
    expect(budget.spent).toBe(5_000);
    expect(budget.reserve(1)).toBe(false);
  });

  it('is no limit at 0, and still counts', () => {
    const budget = new RunBudget(0);
    for (let i = 0; i < 100; i++) {
      expect(budget.reserve(1_000_000)).toBe(true);
      budget.settle(1_000_000, 1_000_000);
    }
    expect(budget.spent).toBe(100_000_000);
    expect(budget.stopped).toBe(false);
  });
});
