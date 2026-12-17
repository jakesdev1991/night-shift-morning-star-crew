/**
 * Sliding-window RPM limiter. One global limiter for the whole crew:
 * agents queue through the broker, they do not each get their own quota.
 */
export class RateLimiter {
  private readonly hits: number[] = [];

  private readonly maxPerMinute: number;
  private readonly now: () => number;

  constructor(maxPerMinute: number, now: () => number = () => Date.now()) {
    this.maxPerMinute = maxPerMinute;
    this.now = now;
    if (maxPerMinute <= 0) throw new Error("maxPerMinute must be positive");
  }

  /** Returns true and records the hit, or false if the window is full. */
  tryAcquire(): boolean {
    const cutoff = this.now() - 60_000;
    while (this.hits.length > 0 && this.hits[0] <= cutoff) this.hits.shift();
    if (this.hits.length >= this.maxPerMinute) return false;
    this.hits.push(this.now());
    return true;
  }

  /** Milliseconds until the next slot frees up (0 if one is free now). */
  retryAfterMs(): number {
    const cutoff = this.now() - 60_000;
    const live = this.hits.filter((t) => t > cutoff);
    if (live.length < this.maxPerMinute) return 0;
    return live[0] + 60_000 - this.now();
  }
}
