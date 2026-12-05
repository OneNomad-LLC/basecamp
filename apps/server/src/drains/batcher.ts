// A drain's buffer: lines wait here until the next delivery. It never grows past `cap`: when it is full the OLDEST line goes, and the loss is counted, so a
// receiver that is down for an hour costs memory for `cap` lines and a number on the drain's page, never a slower app.
export class Batcher<T> {
  private items: T[] = [];
  private lost = 0;

  private readonly cap: number;

  constructor(cap: number) { this.cap = cap; }

  get size(): number { return this.items.length; }

  push(item: T): void {
    this.items.push(item);
    this.trim();
  }

  /** The oldest `n` lines, removed. */
  take(n: number): T[] { return this.items.splice(0, n); }

  /** Lines whose delivery failed go back in front of the newer ones; whatever no longer fits is the oldest, and is dropped. */
  putBack(items: T[]): void {
    this.items.unshift(...items);
    this.trim();
  }

  /** How many lines were dropped since the last call. */
  takeDropped(): number { const n = this.lost; this.lost = 0; return n; }

  clear(): void { this.items = []; }

  private trim(): void {
    const over = this.items.length - this.cap;
    if (over > 0) { this.items.splice(0, over); this.lost += over; }
  }
}
