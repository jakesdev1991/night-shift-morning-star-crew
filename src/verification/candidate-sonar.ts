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

  // The project_analyses/search API has no `revision` filter (it silently
  // returns the newest analysis), so the candidate revision is matched
  // client-side over a bounded page of recent analyses.
  let analyses: Array<{ key?: string; revision?: string }>;
  try {
    const url = `${base}/api/project_analyses/search?project=${encodeURIComponent(options.projectKey)}&ps=100`;
    const body = (await json(await fetchImpl(url, { headers: { Authorization: (auth) } }))) as { analyses?: Array<{ key?: string; revision?: string }> };
    analyses = body.analyses ?? [];
  } catch (error) {
    return fail(`analysis lookup failed: ${(error as Error).message}`);
  }
  if (analyses.length === 0) return fail("no Sonar analysis exists for the candidate commit");
  const analysis = analyses.find((entry) => entry.revision === att.candidateCommit);
  if (!analysis) {
    return fail(`analysis revision missing or mismatched: newest ${analyses[0].revision ?? "none"}`);
  }
  if (!analysis.key) return fail("analysis record missing id");

  let gateStatus: string | undefined;
  try {
    const url = `${base}/api/qualitygates/project_status?analysisId=${encodeURIComponent(analysis.key)}`;
    const body = (await json(await fetchImpl(url, { headers: { Authorization: (auth) } }))) as { projectStatus?: { status?: string } };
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

export interface PrSonarOptions {
  projectKey: string;
  /** Optional SONAR_TOKEN; the public project also answers anonymous reads. Never logged. */
  token?: string;
  pullRequest: number;
  attestation: CandidateAttestation;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Candidate-bound Sonar verification for a pull request: polls the
 * pullRequest-scoped analysis list until an analysis exists whose revision
 * is exactly the candidate commit, then reads the quality gate for that
 * analysis id. A missing analysis is a real timeout verdict, never a pass.
 */
export async function verifyCandidatePrSonar(options: PrSonarOptions): Promise<SonarVerification> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.baseUrl ?? "https://sonarcloud.io").replace(/\/$/, "");
  const headers: Record<string, string> = options.token
    ? { Authorization: `Basic ${Buffer.from(`${options.token}:`).toString("base64")}` }
    : {};
  const att = options.attestation;
  const pollMs = Math.max(1, options.pollMs ?? 10_000);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 600_000);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  const fail = (reason: string): SonarVerification => ({
    ok: false,
    reason,
    evidence: `${attestationEvidence(att)} pr=${options.pullRequest} sonar:unverified(${reason})`,
  });

  let lastDetail = "no pull request analysis observed yet";
  for (;;) {
    try {
      // Pull-request analyses are listed by project_pull_requests/list and
      // gated by project_status?pullRequest=<n>. The project_analyses/search
      // endpoint does NOT return PR analyses: it silently ignores the
      // pullRequest/revision filters and lists main-branch analyses only
      // (proven live 2026-12-23: PR #67 analyzed and green, search returned 36
      // main analyses and no candidate revision).
      const listUrl = `${base}/api/project_pull_requests/list?project=${encodeURIComponent(options.projectKey)}`;
      const listBody = (await json(await fetchImpl(listUrl, { headers }))) as {
        pullRequests?: Array<{ key?: string; commit?: { sha?: string }; status?: { qualityGateStatus?: string }; analysisDate?: string }>;
      };
      const pull = (listBody.pullRequests ?? []).find((entry) => entry.key === String(options.pullRequest));
      if (pull && pull.commit?.sha === att.candidateCommit) {
        const gateUrl = `${base}/api/qualitygates/project_status?projectKey=${encodeURIComponent(options.projectKey)}&pullRequest=${encodeURIComponent(String(options.pullRequest))}`;
        const gateBody = (await json(await fetchImpl(gateUrl, { headers }))) as { projectStatus?: { status?: string } };
        const gateStatus = gateBody.projectStatus?.status ?? pull.status?.qualityGateStatus;
        const ok = gateStatus === "OK";
        return {
          ok,
          revision: att.candidateCommit,
          gateStatus,
          reason: ok ? "candidate PR analysis gate OK" : `candidate PR analysis gate is ${gateStatus ?? "unknown"}`,
          evidence: `${attestationEvidence(att)} pr=${options.pullRequest} sonar:pullRequest commit=${pull.commit.sha} gate=${gateStatus ?? "unknown"} analysis=${pull.analysisDate ?? "pending"}`,
        };
      }
      if (pull) {
        lastDetail = `PR #${options.pullRequest} analysis is for commit ${(pull.commit?.sha ?? "none").slice(0, 12)}, not candidate ${att.candidateCommit.slice(0, 12)}`;
      } else {
        lastDetail = `no pull request record for PR #${options.pullRequest} yet`;
      }
    } catch (error) {
      lastDetail = `sonar api error: ${(error as Error).message}`;
    }
    if (Date.now() >= deadline) {
      return fail(
        `no SonarCloud analysis reported for PR #${options.pullRequest} revision ${att.candidateCommit.slice(0, 12)} within ${timeoutMs}ms (${lastDetail})`,
      );
    }
    await sleep(pollMs);
  }
}
