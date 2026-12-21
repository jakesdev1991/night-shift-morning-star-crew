export { SafetyBroker } from "./safety/broker.ts";
export type { BrokerConfig, BrokerStatus, ModelCallEstimate } from "./safety/broker.ts";
export { BudgetController } from "./safety/budget.ts";
export type { BudgetOptions, BudgetSnapshot, Reconciliation, Reservation } from "./safety/budget.ts";
export { RateLimiter } from "./safety/rate-limiter.ts";
export {
  killSwitchEngaged,
  engageKillSwitch,
  disengageKillSwitch,
  killSwitchPath,
} from "./safety/kill-switch.ts";
export { runTirion, scrubEnv, PROVIDER_ENV_KEYS } from "./execution/tirion.ts";
export { CREW_ROLES } from "./crew/roles.ts";
export {
  crewDefinition,
  createEchoProvider,
  createGatewayProvider,
  createCrewApp,
  runCrewRole,
  runCrewWorkflow,
} from "./crew/omega.ts";
export type { CrewRunResult, WorkflowResult, WorkflowStepResult } from "./crew/omega.ts";
export { createCrewAgents, createCrewTools, crewAgentIds } from "./crew/agents.ts";
export { CONTEST_APPROVED_NIM_MODELS, CONTEST_PROVIDER_PROFILES, isContestApprovedNimModel } from "./crew/provider-policy.ts";
export { brokeredProvider, estimateRequestTokens, NIM_MODEL_PRICING, pricingForModel } from "./crew/brokered-provider.ts";
export { renderLeanTrace, verifyTraceChain, usdToMicros } from "./safety/ledger-trace.ts";
export type { BudgetTraceEvent, LedgerTraceSnapshot, LedgerAction } from "./safety/ledger-trace.ts";
export { verifyBudgetTraceWithLean } from "./verification/lean-trace.ts";
export type { LeanTraceProof, LeanTraceOptions } from "./verification/lean-trace.ts";
export { mergeGate } from "./verification/merge-gate.ts";
export { CheckpointStore } from "./persistence/checkpoints.ts";
export { morningReport } from "./reporting/morning-report.ts";
export { createEvidenceCapsule, verifyEvidenceCapsule } from "./evidence/capsule.ts";
export type { CapsuleInput, CapsuleVerdict } from "./evidence/capsule.ts";
export { runTournament, assessChangeRisk, renderTournamentReplay } from "./lab/tournament.ts";
export type { LabCandidate, LabGate, LabResult, CandidateEvaluation, MissionKind, RiskAssessment } from "./lab/tournament.ts";
export { HostedEmbeddings } from "./memory/embeddings.ts";
export type { HostedEmbeddingOptions } from "./memory/embeddings.ts";
export { LocalVectorStore } from "./memory/vector-store.ts";
export type { MemoryRecord } from "./memory/vector-store.ts";
export { trialPatch } from "./lab/worktree.ts";
export type { PatchTrial } from "./lab/worktree.ts";
export { EvolutionMemory } from "./memory/evolution-memory.ts";
export { planCandidateLimit } from "./lab/tournament.ts";
export { HostedReranker } from "./memory/rerank.ts";
export type { HostedRerankerOptions, RerankedDocument } from "./memory/rerank.ts";
export {
  NVIDIA_EMBED_MODEL, NVIDIA_EMBED_ENDPOINT, NVIDIA_EMBED_DIMENSIONS,
  NVIDIA_RERANK_MODEL, NVIDIA_RERANK_ENDPOINT,
  createNvidiaEmbeddings, createNvidiaReranker,
} from "./memory/nvidia-retrieval.ts";
export type { NvidiaRetrievalOptions } from "./memory/nvidia-retrieval.ts";
export { indexCodebase } from "./memory/code-index.ts";
export type { IndexSummary } from "./memory/code-index.ts";
export { HostedDecider } from "./lab/decider.ts";
export type { HostedDeciderOptions, DeciderChoice } from "./lab/decider.ts";
export { runEvolutionMission } from "./lab/mission.ts";
export type { MissionRun } from "./lab/mission.ts";
export { renderEvolutionDashboard } from "./lab/dashboard.ts";
export { createHostedDeciderFromEnv } from "./lab/decider.ts";
export { rememberReviewedOutcome } from "./memory/outcomes.ts";
export type { OutcomeKind } from "./memory/outcomes.ts";
export { createOmegaLabPlanner } from "./lab/omega-planner.ts";
export { createPatchEvaluator } from "./lab/patch-evaluator.ts";
export { DeciderCouncil } from "./lab/decider.ts";
export { createTirionEvaluator } from "./lab/tirion-evaluator.ts";
export type { TirionArenaOptions, TirionExecution, ArenaVerification } from "./lab/tirion-evaluator.ts";
export { attestationEvidence, evidenceBindsCandidate } from "./lab/candidate-attestation.ts";
export type { CandidateAttestation } from "./lab/candidate-attestation.ts";
