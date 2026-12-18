import { CheckpointStore } from "./checkpoints.ts";

export interface ResumeVerification {
  resumable: boolean;
  step: string | null;
  reason: string;
}

/**
 * Check that a checkpoint and its manifest are intact before resuming.
 * Missing or corrupt files are reported as not resumable, never thrown.
 */
export async function verifyResume(checkpointPath: string): Promise<ResumeVerification> {
  const store = new CheckpointStore<unknown>(checkpointPath);
  try {
    const checkpoint = await store.load();
    if (!checkpoint) return { resumable: false, step: null, reason: "checkpoint missing" };
    const verified = await store.verifyManifest();
    if (!verified.ok) {
      const detail = [...verified.missing, ...verified.mismatches].join(", ");
      const kind = verified.mismatches.length > 0 ? "mismatch" : "missing";
      return { resumable: false, step: null, reason: `checkpoint manifest ${kind}: ${detail}` };
    }
    return { resumable: true, step: checkpoint.step, reason: "checkpoint manifest verified" };
  } catch (err) {
    return {
      resumable: false,
      step: null,
      reason: `checkpoint unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
