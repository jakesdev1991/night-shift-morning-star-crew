export interface ReviewChecklist {
  diffReviewed: boolean;
  noSecretsInDiff: boolean;
  scopeBounded: boolean;
}

export function reviewApproved(checks: ReviewChecklist): boolean {
  return checks.diffReviewed && checks.noSecretsInDiff && checks.scopeBounded;
}
