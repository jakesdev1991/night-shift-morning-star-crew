export interface Handoff {
  from: string;
  to: string;
  job: string;
  at: string;
}

export function makeHandoff(from: string, to: string, job: string): Handoff {
  return { from, to, job, at: new Date().toISOString() };
}

export type HandoffVerdict = "accepted" | "missing" | "conflicting";

/**
 * Deterministic handoff semantics. The controller owns routing; the
 * models requested handoff is classified, never obeyed blindly:

export type HandoffVerdict = "accepted" | "missing" | "conflicting";

/**
 * Deterministic handoff semantics. The controller owns routing; the
 * model's requested handoff is classified, never obeyed blindly:
 * accepted when it matches the controller's next role, missing when
 * the model requested none while work remains, conflicting when it
 * requests a different role or a handoff after completion.
 */
export function classifyHandoff(
  requested: string | null,
  expectedNext: string | null,
): HandoffVerdict {
  if (requested === null) return expectedNext === null ? "accepted" : "missing";
  return requested === expectedNext ? "accepted" : "conflicting";
}
