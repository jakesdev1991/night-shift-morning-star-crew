import { loadJsonState, saveJsonState } from "./state-store.ts";

/**
 * Sliding-window RPM limiter. One global limiter for the whole crew:
 * agents queue through the broker, they do not each get their own quota.
 *
 * Hits are persisted when a state file is provided, so a restart does not
 * hand the crew a fresh minute of quota. Expired hits are pruned on load.
 */
export class RateLimiter {
  private hits: number[] = [];

  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private readonly stateFile?: string;

  constructor(maxPerMinute: number, now: () => number = () => Date.now(), stateFile?: string) {
    this.maxPerMinute = maxPerMinute;
    this.now = now;
    this.stateFile = stateFile;
    if (maxPerMinute <= 0) throw new Error("maxPerMinute must be positive");
    if (this.stateFile) {
      const state = loadJsonState<{ hits: number[] }>(this.stateFile);
      if (state) this.hits = state.hits.filter((t) => t > this.now() - 60_000);
    }
  }

  /** Returns true and records the hit, or false if the window is full. */
  tryAcquire(): boolean {
    this.prune();
    if (this.hits.length >= this.maxPerMinute) return false;
    this.hits.push(this.now());
    this.persist();
    return true;
  }

  /** Milliseconds until the next slot frees up (0 if one is free now). */
  retryAfterMs(): number {
    const cutoff = this.now() - 60_000;
    const live = this.hits.filter((t) => t > cutoff);
    if (live.length < this.maxPerMinute) return 0;
    return live[0] + 60_000 - this.now();
  }

  private prune(): void {
    const cutoff = this.now() - 60_000;
    while (this.hits.length > 0 && this.hits[0] <= cutoff) this.hits.shift();
  }

  private persist(): void {
    if (!this.stateFile) return;
    saveJsonState(this.stateFile, { hits: this.hits });
  }
}
