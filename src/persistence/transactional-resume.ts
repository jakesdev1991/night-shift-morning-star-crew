import type { ResumeVerification } from "./resume.ts";
import { TransactionalCheckpointStore } from "./transactional.ts";

/**
 * Check that a transactional checkpoint and its COMMIT pointer are intact
 * before resuming. Missing or corrupt files are reported as not resumable,
 * never thrown.
 */
export async function verifyTransactionalResume(dir: string): Promise<ResumeVerification> {
  const store = new TransactionalCheckpointStore<unknown>(dir);
  try {
    const verification = await store.verify();
    if (!verification.ok || verification.step === null) {
      return {
        resumable: false,
        step: null,
        reason: `transactional checkpoint unverified: ${verification.detail}`,
      };
    }
    return {
      resumable: true,
      step: verification.step,
      reason: `transactional checkpoint verified (${verification.source})`,
    };
  } catch (err) {
    return {
      resumable: false,
      step: null,
      reason: `transactional checkpoint unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
