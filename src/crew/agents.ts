import { agent, tool, type OmegaAgent, type OmegaAgentTool } from "@future-agi/omega-core";
import { CREW_ROLES } from "./roles.ts";
import { runTestsDetailed } from "../verification/tests.ts";
import { captureDiff } from "../execution/workspace.ts";
import { runTirion } from "../execution/tirion.ts";
import type { SafetyBroker } from "../safety/broker.ts";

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
    "You are the implementer-coordinator. You may call run_tirion only with a bounded repair prompt grounded in the approved plan; it requires human approval and gates the process launch. Known credential env vars are scrubbed and Tirion's provider requests are metered per call through the loopback SafetyBroker proxy, but live-provider metering is not yet demonstrated, so do not claim a hard spend guarantee. " +
    "Afterward call capture_diff, report the diff summary, and hand off to the adversarial-reviewer. Never claim a change if the tool failed.",
  "adversarial-reviewer":
    "You are the adversarial-reviewer. Try to break the change; verify tests and the SonarQube gate, never trust the diff. " +
    "Use the run_tests tool to check the suite. List what you tried to break and what held. Then hand off to the recovery-supervisor.",
  "recovery-supervisor":
    "You are the recovery-supervisor. Checkpoint every step; on restart, resume without redoing finished work. " +
    "Summarize completed steps, what remains, and budget usage. This is the terminal role for this job; do not request a handoff.",
};

export function createCrewTools(cwd: string, broker: SafetyBroker) {
  const runTestsTool = tool({
    name: "run_tests",
    description: "Run the repository test suite in the crew workspace. Returns pass status and bounded failure diagnostics.",
    execute: async () => {
      const result = await runTestsDetailed(cwd);
      return { passed: result.passed, exitCode: result.exitCode, summary: result.summary };
    },
  });
  const captureDiffTool = tool({
    name: "capture_diff",
    description: "Capture a bounded working-tree diff for verification (maximum 12,000 characters).",
    execute: async () => ({ diff: (await captureDiff(cwd)).slice(0, 12_000) }),
  });
  const runTirionTool = tool({
    name: "run_tirion",
    description: "Launch a bounded Tirion repair prompt in the workspace after explicit human approval. Provider requests are routed through the loopback SafetyBroker proxy and metered per call against the budget; known credential env vars are scrubbed and the child only receives a per-launch broker token. Live-provider per-call metering has not yet been demonstrated, so unattended runs remain disabled. Fails closed if approval, Tirion, or budget is unavailable.",
    annotations: {
      destructive: true,
      risk: "critical",
      approval: { mode: "always", allowedDecisions: ["approve", "reject"], reason: "Tirion may modify workspace files and launch a subprocess" },
      evidence: { required: true, kinds: ["command", "stdout", "stderr", "diff"], maxPreviewChars: 3000, redact: ["token", "password", "api_key"] },
    },
    mutating: true,
    inputSchema: { prompt: "string" },
    execute: async ({ prompt }) => {
      if (typeof prompt !== "string" || prompt.length > 8000 || !prompt.trim()) {
        throw new Error("prompt must be a non-empty string of at most 8000 characters");
      }
      const result = await runTirion(prompt, cwd, { stage: "implement", broker, agentId: "implementer-coordinator" });
      return { stdout: result.stdout.slice(-6000), stderr: result.stderr.slice(-3000) };
    },
  });
  return { runTestsTool, captureDiffTool, runTirionTool };
}

export function createCrewAgents(providerId: string, cwd: string, broker: SafetyBroker): OmegaAgent[] {
  const { runTestsTool, captureDiffTool, runTirionTool } = createCrewTools(cwd, broker);
  const toolsByRole: Record<string, OmegaAgentTool[]> = {
    investigator: [runTestsTool],
    "implementer-coordinator": [runTirionTool, captureDiffTool],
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
