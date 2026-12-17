import { agent, tool, type OmegaAgent } from "@future-agi/omega-core";
import { CREW_ROLES } from "./roles.ts";
import { runTests } from "../verification/tests.ts";
import { captureDiff } from "../execution/workspace.ts";

/**
 * The five Omega crew agents, defined for real with instructions,
 * tools, and handoffs matching `CREW_ROLES`.
 *
 * Tools are real: `run_tests` runs the repo test suite, `capture_diff`
 * captures the working-tree diff. Both are bound to `cwd` at creation
 * time. The model is the brokered provider's id — agents never name a
 * raw vendor model string, which would bypass the broker.
 */

const SAFETY_RULES = [
  "Every model call goes through the safety broker; never assume a direct provider call is possible.",
  "Never print, log, or commit API keys or tokens.",
  "Stay inside the bounded job you were given; do not expand scope without handing off.",
  "Report failures honestly: say what failed and why, alongside what succeeded.",
].join(" ");

const INSTRUCTIONS: Record<string, string> = {
  architect:
    "You are the architect. Turn a finding into a bounded repair plan with acceptance checks. " +
    "Name the files to change, the smallest fix, and how you will prove it works. " +
    "Hand off to the investigator to reproduce, or to the implementer-coordinator to execute.",
  investigator:
    "You are the investigator. Reproduce the SonarQube finding or failing test before any fix is attempted. " +
    "Use the run_tests tool to confirm the failure. Describe the exact reproduction, then hand off to the architect.",
  "implementer-coordinator":
    "You are the implementer-coordinator. Hand the repair job to Tirion through the safety broker and capture its diff. " +
    "Use the capture_diff tool to record what changed. Then hand off to the adversarial-reviewer.",
  "adversarial-reviewer":
    "You are the adversarial-reviewer. Try to break the change; verify tests and the SonarQube gate, never trust the diff. " +
    "Use the run_tests tool to check the suite. List what you tried to break and what held. Then hand off to the recovery-supervisor.",
  "recovery-supervisor":
    "You are the recovery-supervisor. Checkpoint every step; on restart, resume without redoing finished work. " +
    "Summarize completed steps, what remains, and budget usage. Then hand off to the architect for the next job.",
};

export function createCrewTools(cwd: string) {
  const runTestsTool = tool({
    name: "run_tests",
    description: "Run the repository test suite in the crew workspace. Returns true when all tests pass.",
    execute: async () => ({ passed: await runTests(cwd) }),
  });
  const captureDiffTool = tool({
    name: "capture_diff",
    description: "Capture the working-tree diff produced so far, for verification. Returns the diff text.",
    execute: async () => ({ diff: await captureDiff(cwd) }),
  });
  return { runTestsTool, captureDiffTool };
}

export function createCrewAgents(providerId: string, cwd: string): OmegaAgent[] {
  const { runTestsTool, captureDiffTool } = createCrewTools(cwd);
  const toolsByRole: Record<string, ReturnType<typeof createCrewTools>[keyof ReturnType<typeof createCrewTools>][]> = {
    investigator: [runTestsTool],
    "implementer-coordinator": [captureDiffTool],
    "adversarial-reviewer": [runTestsTool],
  };

  return CREW_ROLES.map((role) =>
    agent({
      id: role.name,
      name: role.name,
      instructions: `${INSTRUCTIONS[role.name] ?? role.responsibility} ${SAFETY_RULES}`,
      model: providerId,
      tools: toolsByRole[role.name] ?? [],
      handoffs: role.handsOffTo,
      description: role.responsibility,
    }),
  );
}

export function crewAgentIds(): string[] {
  return CREW_ROLES.map((r) => r.name);
}
