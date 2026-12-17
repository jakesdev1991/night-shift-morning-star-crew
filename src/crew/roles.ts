export interface CrewRole {
  name: string;
  responsibility: string;
  handsOffTo: string[];
}

/** The Omega crew: explicit roles, explicit handoffs, no free-for-all. */
export const CREW_ROLES: CrewRole[] = [
  {
    name: "architect",
    responsibility: "Turn a finding into a bounded repair plan with acceptance checks.",
    handsOffTo: ["investigator", "implementer-coordinator"],
  },
  {
    name: "investigator",
    responsibility: "Reproduce the SonarQube finding or failing test before any fix is attempted.",
    handsOffTo: ["architect"],
  },
  {
    name: "implementer-coordinator",
    responsibility: "Hand the repair job to Tirion through the safety broker and capture its diff.",
    handsOffTo: ["adversarial-reviewer"],
  },
  {
    name: "adversarial-reviewer",
    responsibility: "Try to break the change; verify tests and the SonarQube gate, never trust the diff.",
    handsOffTo: ["recovery-supervisor"],
  },
  {
    name: "recovery-supervisor",
    responsibility: "Checkpoint every step; on restart, resume without redoing finished work.",
    handsOffTo: ["architect"],
  },
];
