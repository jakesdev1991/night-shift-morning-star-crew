import { loadJsonState, saveJsonState } from "./state-store.ts";

export interface RateQueueOptions {
  maxQueueLength?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Sliding-window RPM limiter with a bounded in-process wait queue;
 * persisted hits prevent a restart from handing the crew a fresh minute.
 * State-file coordination remains single-process only.
 */
export class RateLimiter {
  private hits: number[] = [];
  private queued = 0;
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

  /** Wait for an RPM slot with a bounded queue, timeout, and cancellation. */
  async acquire(options: RateQueueOptions = {}): Promise<void> {
    const maxQueueLength = options.maxQueueLength ?? 32;
    const timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(maxQueueLength) || maxQueueLength < 0) throw new Error("maxQueueLength must be a non-negative safe integer");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeoutMs must be non-negative");
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("rate-limit queue canceled");
    if (this.tryAcquire()) return;
    if (this.queued >= maxQueueLength) throw new Error("rate-limit queue full");
    this.queued++;
    const deadline = this.now() + timeoutMs;
    try {
      while (true) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("rate-limit queue canceled");
        if (this.tryAcquire()) return;
        const remaining = deadline - this.now();
        if (remaining <= 0) throw new Error("rate-limit queue timed out");
        await this.wait(Math.max(1, Math.min(this.retryAfterMs(), remaining)), options.signal);
      }
    } finally {
      this.queued--;
    }
  }

  /** Milliseconds until the next slot frees up (0 if one is free now). */
  retryAfterMs(): number {
    const cutoff = this.now() - 60_000;
    const live = this.hits.filter((t) => t > cutoff);
    if (live.length < this.maxPerMinute) return 0;
    return Math.max(0, live[0] + 60_000 - this.now());
  }

  private wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
      const onAbort = () => { cleanup(); reject(signal?.reason ?? new Error("rate-limit queue canceled")); };
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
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
