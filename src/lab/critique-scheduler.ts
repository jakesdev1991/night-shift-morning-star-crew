/**
 * Bounded parallel job pool for independent critique jobs (PR4).
 *
 * Design constraints enforced here:
 *  - bounded concurrency (never an unbounded Promise.all)
 *  - per-job timeout with its own AbortSignal that is aborted on timeout,
 *    fatal error or parent abort (propagates to the HTTP request via
 *    Omega run signal -> ModelRequest.signal -> fetch)
 *  - a fatal error stops scheduling new jobs and cancels in-flight jobs
 *  - results are returned in INPUT order regardless of completion order
 *  - the pool waits for in-flight jobs to settle (bounded by abortGraceMs);
 *    a timed-out promise is not proof the work stopped, so `settled` says
 *    whether the underlying job promise actually finished
 *  - onOutcome is awaited per outcome (callers serialize audit writes); a
 *    throw from onOutcome is treated as fatal and stops the pool
 */
export interface ScheduledJob<T> {
  id: string;
  run: (signal: AbortSignal) => Promise<T>;
}

export type JobStatus = "ok" | "failed" | "timeout" | "aborted" | "skipped";

export interface JobOutcome<T> {
  id: string;
  status: JobStatus;
  value?: T;
  error?: string;
  fatal?: boolean;
  /** True when the underlying run() promise actually settled before return. */
  settled: boolean;
  durationMs: number;
  startedAt: string;
}

export interface PoolOptions<T> {
  concurrency: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Grace period after abort to wait for an in-flight job promise to settle. */
  abortGraceMs?: number;
  /** Classify an error as fatal (stops the pool and aborts active jobs). */
  isFatal?: (error: unknown) => boolean;
  /** Awaited for each outcome as it completes (completion order). */
  onOutcome?: (outcome: JobOutcome<T>) => void | Promise<void>;
  now?: () => number;
}

export interface PoolResult<T> {
  /** One outcome per input job, in input order. */
  outcomes: JobOutcome<T>[];
  fatalError: unknown | null;
  aborted: boolean;
  maxActive: number;
}

const sleep = (ms: number, now: () => number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  void now;
  void timer;
});

export async function runBoundedPool<T>(jobs: ScheduledJob<T>[], options: PoolOptions<T>): Promise<PoolResult<T>> {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 64) {
    throw new Error(`pool concurrency must be a safe integer in [1, 64], got ${options.concurrency}`);
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error(`pool timeoutMs must be a positive safe integer, got ${options.timeoutMs}`);
  }
  const now = options.now ?? (() => Date.now());
  const graceMs = Math.max(0, options.abortGraceMs ?? 2000);
  const outcomes: Array<JobOutcome<T> | undefined> = new Array(jobs.length).fill(undefined);
  const settlePromises = new Map<number, Promise<void>>();
  const activeControllers = new Set<AbortController>();

  let nextIndex = 0;
  let active = 0;
  let maxActive = 0;
  let stopping = false;
  let aborted = Boolean(options.signal?.aborted);
  let fatalError: unknown | null = null;

  // A parent abort stops scheduling immediately and cancels everything active.
  const onParentAbort = (): void => {
    aborted = true;
    stopping = true;
    for (const c of activeControllers) c.abort();
  };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  if (aborted) onParentAbort();

  const markSkipped = (index: number): void => {
    outcomes[index] = { id: jobs[index].id, status: "skipped", error: aborted ? "aborted before start" : "not scheduled after fatal failure", settled: true, durationMs: 0, startedAt: new Date(now()).toISOString() };
  };

  const runOne = async (index: number): Promise<void> => {
    const job = jobs[index];
    const controller = new AbortController();
    activeControllers.add(controller);
    active += 1;
    if (active > maxActive) maxActive = active;
    const startedAt = new Date(now()).toISOString();
    const started = now();
    let timedOut = false;
    let jobDone = false;
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => { resolveSettled = resolve; });
    settlePromises.set(index, settledPromise);

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    if (options.signal?.aborted) controller.abort();

    let jobPromise: Promise<T>;
    try {
      jobPromise = Promise.resolve().then(() => job.run(controller.signal));
    } catch (error) {
      jobPromise = Promise.reject(error);
    }
    // Track actual settlement independently from the race.
    jobPromise.then(() => { jobDone = true; resolveSettled(); }, () => { jobDone = true; resolveSettled(); });

    const abortRace = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("job aborted"), { name: "AbortError" }));
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    // Avoid unhandled rejection of the race when the job wins.
    abortRace.catch(() => {});

    let outcome: JobOutcome<T>;
    try {
      const value = await Promise.race([jobPromise, abortRace]);
      outcome = { id: job.id, status: "ok", value, settled: jobDone, durationMs: now() - started, startedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fatal = options.isFatal?.(error) === true || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
      if (fatal) {
        if (fatalError === null) fatalError = error;
        stopping = true;
        for (const c of activeControllers) c.abort();
        outcome = { id: job.id, status: "failed", error: message, fatal: true, settled: false, durationMs: now() - started, startedAt };
      } else if (timedOut) {
        outcome = { id: job.id, status: "timeout", error: `job timed out after ${options.timeoutMs}ms`, settled: false, durationMs: now() - started, startedAt };
      } else if (controller.signal.aborted) {
        outcome = { id: job.id, status: "aborted", error: aborted ? "aborted before completion" : "aborted after fatal failure", settled: false, durationMs: now() - started, startedAt };
      } else {
        outcome = { id: job.id, status: "failed", error: message, settled: false, durationMs: now() - started, startedAt };
      }
    } finally {
      clearTimeout(timeoutTimer);
    }

    // A timed-out/aborted job may still be running underneath: wait (bounded)
    // for the real promise to settle so callers know cancellation truthfully.
    if (!jobDone) {
      await Promise.race([settledPromise, new Promise<void>((resolve) => setTimeout(resolve, graceMs))]);
    }
    outcome.settled = jobDone;
    activeControllers.delete(controller);
    active -= 1;
    outcomes[index] = outcome;

    if (options.onOutcome) {
      try {
        await options.onOutcome(outcome);
      } catch (error) {
        if (fatalError === null) fatalError = error;
        stopping = true;
        for (const c of activeControllers) c.abort();
      }
    }
  };

  const worker = async (): Promise<void> => {
    while (true) {
      if (stopping || aborted) return;
      const index = nextIndex;
      if (index >= jobs.length) return;
      nextIndex += 1;
      await runOne(index);
    }
  };

  const workers: Array<Promise<void>> = [];
  const workerCount = Math.min(options.concurrency, Math.max(1, jobs.length));
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());
  await Promise.all(workers);

  // Any job never picked up (stopped early) gets a skipped outcome and is
  // reported through onOutcome so the caller can log it as unavailable.
  for (let i = 0; i < jobs.length; i += 1) {
    if (outcomes[i] === undefined) {
      markSkipped(i);
      if (options.onOutcome) {
        try {
          await options.onOutcome(outcomes[i]!);
        } catch (error) {
          if (fatalError === null) fatalError = error;
        }
      }
    }
  }
  options.signal?.removeEventListener("abort", onParentAbort);

  // Wait (bounded, one shared grace window) for any still-running underlying
  // promises from aborted jobs.
  if (settlePromises.size > 0) {
    await Promise.race([
      Promise.allSettled([...settlePromises.values()]),
      new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
    ]);
  }

  return {
    outcomes: outcomes as JobOutcome<T>[],
    fatalError,
    aborted: aborted || stopping,
    maxActive,
  };
}

export { sleep as schedulerSleep };
