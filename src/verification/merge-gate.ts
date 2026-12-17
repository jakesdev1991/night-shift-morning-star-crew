export interface GateInputs {
  testsPassed: boolean;
  sonarGatePassed: boolean;
  reviewerApproved: boolean;
}

export interface GateVerdict {
  mergeable: boolean;
  reasons: string[];
}

/**
 * SonarQube and the test suite have authority. No agent can vote itself
 * past a failed gate; every input must pass.
 */
export function mergeGate(inputs: GateInputs): GateVerdict {
  const reasons: string[] = [];
  if (!inputs.testsPassed) reasons.push("test suite failing");
  if (!inputs.sonarGatePassed) reasons.push("SonarQube quality gate failing");
  if (!inputs.reviewerApproved) reasons.push("adversarial reviewer has not approved");
  return { mergeable: reasons.length === 0, reasons };
}
