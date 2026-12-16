/**
 * `--active-turns <n>`: at most `n` of a team's turns run at once, and a seat whose turn is due waits for a place, in
 * the order they came. A container costs little while it waits; a turn is what takes memory and a processor, so a
 * team can be larger than its machine. Left out, no turn waits.
 */
export class TurnSlots {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(most = Number.POSITIVE_INFINITY) {
    this.free = most;
  }

  take(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((start) => this.waiting.push(start));
  }

  give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free += 1;
  }

  /** The run has ended: nobody waits any longer. */
  open(): void {
    this.free = Number.POSITIVE_INFINITY;
    for (const start of this.waiting.splice(0)) start();
  }
}
