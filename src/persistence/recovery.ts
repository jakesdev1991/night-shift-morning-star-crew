import type { CheckpointStore } from "./checkpoints.ts";

/**
 * Resume plan after a restart: completed steps are never redone.
 * Returns the steps still to run, in order.
 */
export async function remainingSteps<T extends { completedSteps: string[] }>(
  store: CheckpointStore<T>,
  allSteps: string[],
): Promise<string[]> {
  const checkpoint = await store.load();
  if (!checkpoint) return [...allSteps];
  const done = new Set(checkpoint.state.completedSteps);
  return allSteps.filter((s) => !done.has(s));
}
