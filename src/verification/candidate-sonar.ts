import type { CandidateAttestation } from "../lab/candidate-attestation.ts";
import { attestationEvidence } from "../lab/candidate-attestation.ts";

export interface SonarVerification {
  ok: boolean;
  analysisId?: string;
  revision?: string;
  gateStatus?: string;
  reason: string;
  /** Gate evidence string that the arena can bind: includes commit and diff hash. */
  evidence: string;
}

export interface SonarVerifyOptions {
  projectKey: string;
  /** SONAR_TOKEN; never logged. */
  token: string;
  attestation: CandidateAttestation;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

const json = async (res: Response): Promise<unknown> => {
  if (!res.ok) throw new Error(`sonar api ${res.status}`);
  return res.json();
};

/**
 * Verifies that SonarCloud actually analyzed the candidate commit and that
 * the analysis's quality gate passed. A green project gate on main proves
 * nothing about a candidate; the analysis must name the candidate revision.
 * Fails closed on any missing or mismatched evidence.
 */
export async function verifyCandidateSonar(options: SonarVerifyOptions): Promise<SonarVerification> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.baseUrl ?? "https://sonarcloud.io").replace(/\/$/, "");
  const auth = `Basic ${Buffer.from(`${options.token}:`).toString("base64")}`;
  const att = options.attestation;
  const fail = (reason: string): SonarVerification => ({
    ok: false,
    reason,
    evidence: `${attestationEvidence(att)} sonar:unverified(${reason})`,
  });

  let analyses: Array<{ key?: string; revision?: string }>;
  try {
    const url = `${base}/api/project_analyses/search?project=${encodeURIComponent(options.projectKey)}&revision=${encodeURIComponent(att.candidateCommit)}&ps=1`;
    const body = (await json(await fetchImpl(url, { headers: { Authorization: auth } }))) as { analyses?: Array<{ key?: string; revision?: string }> };
    analyses = body.analyses ?? [];
  } catch (error) {
    return fail(`analysis lookup failed: ${(error as Error).message}`);
  }
  if (analyses.length === 0) return fail("no Sonar analysis exists for the candidate commit");
  const analysis = analyses[0];
  if (!analysis.key) return fail("analysis record missing id");
  if (analysis.revision !== att.candidateCommit) {
    return fail(`analysis revision missing or mismatched: ${analysis.revision ?? "none"}`);
  }

  let gateStatus: string | undefined;
  try {
    const url = `${base}/api/qualitygates/project_status?analysisId=${encodeURIComponent(analysis.key)}`;
    const body = (await json(await fetchImpl(url, { headers: { Authorization: auth } }))) as { projectStatus?: { status?: string } };
    gateStatus = body.projectStatus?.status;
  } catch (error) {
    return fail(`quality gate lookup failed: ${(error as Error).message}`);
  }
  if (gateStatus !== "OK") {
    return {
      ok: false,
      analysisId: analysis.key,
      revision: att.candidateCommit,
      gateStatus,
      reason: `candidate quality gate is ${gateStatus ?? "unknown"}`,
      evidence: `${attestationEvidence(att)} sonar:analysis=${analysis.key} gate=${gateStatus ?? "unknown"}`,
    };
  }
  return {
    ok: true,
    analysisId: analysis.key,
    revision: att.candidateCommit,
    gateStatus,
    reason: "candidate analysis gate OK",
    evidence: `${attestationEvidence(att)} sonar:analysis=${analysis.key} gate=OK`,
  };
}
