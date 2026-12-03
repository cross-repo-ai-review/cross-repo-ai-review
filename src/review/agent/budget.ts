/**
 * The tokens one review run may spend across all its model steps.
 * A call is reserved for before it is made, at what it could cost at most, and settled with what it
 * cost, so steps that run side by side cannot pass the limit together. A limit of 0 is no limit,
 * and the spending is still counted.
 */
export class RunBudget {
  private committed = 0;
  private reserved = 0;
  private refused = false;

  constructor(readonly limit: number) {}

  /** Whether `tokens` more may be spent; if so they are held until `settle`. */
  reserve(tokens: number): boolean {
    if (this.limit > 0 && this.committed + this.reserved + tokens > this.limit) {
      this.refused = true;
      return false;
    }
    this.reserved += tokens;
    return true;
  }

  /** Gives back a reservation and counts what the call really cost. */
  settle(reserved: number, actual: number): void {
    this.reserved -= reserved;
    this.committed += actual;
  }

  /** Tokens the finished calls cost. */
  get spent(): number {
    return this.committed;
  }

  /** A call was not made because it would have passed the limit. */
  get stopped(): boolean {
    return this.refused;
  }
}
