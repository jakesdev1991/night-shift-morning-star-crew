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
export { runTirion, runMeteredTirion, scrubEnv, PROVIDER_ENV_KEYS, assertTirionStage, resolveTirionUpstream, TIRION_DEFAULT_MODEL } from "./execution/tirion.ts";
export type { TirionResult, MeteredTirionLaunch, TirionStage } from "./execution/tirion.ts";
export { startBrokeredProxy } from "./execution/brokered-proxy.ts";
export type { BrokeredProxy, BrokeredProxyOptions, ProxyRequestRecord } from "./execution/brokered-proxy.ts";
export { CREW_ROLES } from "./crew/roles.ts";
export {
  crewDefinition,
  createEchoProvider,
  createLiteLLMCrewProvider,
  createCrewApp,
  runCrewRole,
  runCrewWorkflow,
} from "./crew/omega.ts";
export type { CrewRunResult, WorkflowResult, WorkflowStepResult } from "./crew/omega.ts";
export { createCrewAgents, createCrewTools, crewAgentIds } from "./crew/agents.ts";
export { APPROVED_LITELLM_ALIASES, PROVIDER_PROFILES, isApprovedLiteLLMAlias } from "./crew/provider-policy.ts";
export { brokeredProvider, estimateRequestTokens, estimateInputTokens, accountUsage, NIM_MODEL_PRICING, pricingForModel } from "./crew/brokered-provider.ts";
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
export { runOmegaEvolution, OMEGA_ROLES } from "./lab/evolution-rounds.ts";
export type { OmegaRole, OmegaProposal, PeerCritique, SynthesisVariant, SynthesisOutput, EvolutionRoundsDeps, EvolutionRoundsResult } from "./lab/evolution-rounds.ts";
export { OMEGA_ROLE_BRIEFS, PEER_REVIEW_BRIEF, SYNTHESIS_BRIEF } from "./lab/evolution-roles.ts";
export { RunLog, verifyRunLog, readRunLog } from "./evidence/run-log.ts";
export type { RunEvent, RunLogVerification } from "./evidence/run-log.ts";
export { morningReportFromRunLog } from "./reporting/run-report.ts";
export { extractSymbols, SymbolIndex } from "./intelligence/symbol-index.ts";
export type { SymbolRecord, SymbolKind, FileSymbols } from "./intelligence/symbol-index.ts";
export { buildDependencyGraph, transitiveDependents, resolveImport } from "./intelligence/dependency-graph.ts";
export type { DependencyGraph } from "./intelligence/dependency-graph.ts";
export { buildRepositoryMap } from "./intelligence/repository-map.ts";
export type { RepositoryMap } from "./intelligence/repository-map.ts";
export { analyzeImpact } from "./intelligence/impact-analyzer.ts";
export type { ImpactReport } from "./intelligence/impact-analyzer.ts";
export { buildContext } from "./intelligence/context-builder.ts";
export type { BuiltContext, ContextRequest, ContextSlice } from "./intelligence/context-builder.ts";
export { buildCodeIntelligence } from "./intelligence/index-manager.ts";
export type { CodeIntelligence } from "./intelligence/index-manager.ts";
export { TIRION_PER_CALL_METERING, TIRION_BROKERED_PROXY } from "./execution/tirion.ts";
export { createBrokeredEvolution, DEFAULT_DISPATCH_CAPS } from "./lab/brokered-evolution.ts";
export type { BrokeredEvolution } from "./lab/brokered-evolution.ts";
export { verifyCandidateSonar, verifyCandidatePrSonar } from "./verification/candidate-sonar.ts";
export type { SonarVerification, SonarVerifyOptions, PrSonarOptions } from "./verification/candidate-sonar.ts";
export { resolveBinary, binaryCandidates } from "./execution/binaries.ts";
export type { BinaryName } from "./execution/binaries.ts";
export { createCandidateArena, candidateScores, buildCandidatePrBody, runCandidateChecks } from "./lab/candidate-arena.ts";
export type { CandidateArena, CandidateArenaDeps, ArenaPull, CheckOutcome } from "./lab/candidate-arena.ts";
export { createLiveCandidateArena } from "./lab/arena-wiring.ts";
export { createGithubPrOps, assertBranchName, parsePrNumber, execCommand } from "./verification/github-pr.ts";
export type { GithubPrOps, CommandRunner, CommandResult } from "./verification/github-pr.ts";
export { attemptWinnerMerge } from "./verification/winner-merge.ts";
export type { MergeDecision } from "./verification/winner-merge.ts";
export { reviewDiff, boundedScopePaths, scanDiffForSecrets } from "./verification/diff-review.ts";
export type { DiffReviewResult, SecretFinding } from "./verification/diff-review.ts";
export {
  parseImplementation, buildImplementPrompt, buildImplementContext, IMPLEMENT_PLAIN_CONTRACT,
  declaredImplementPaths, ImplementScopeError, IMPLEMENT_CONTEXT_MAX_FILES, IMPLEMENT_CONTEXT_MAX_TOTAL_CHARS,
} from "./lab/candidate-implementer.ts";
export type { ImplementationDraft } from "./lab/candidate-implementer.ts";
export { bwrapAvailable, resolveSandbox, sandboxCommand } from "./execution/sandbox.ts";
export { createSandboxedTirionExecutor, buildTirionSandboxArgs, buildTirionSandboxPrefix } from "./execution/tirion-sandbox.ts";
export { loadRoutes, parseRoutes, DEFAULT_ROUTES, assertAllRoutesLiteLLM, ALIAS_ACCOUNTS } from "./routing/model-routing.ts";
export type { RouteSet, RoutePolicy, RouteStage, RouteBackend, AccountPool } from "./routing/model-routing.ts";
export { createLiteLLMProvider, lintLitellmProxyConfig, assertLiteLLMBaseUrl, litellmEnvIssues, requireLiteLLMEnv, DEFAULT_LITELLM_CONFIG_PATH } from "./routing/litellm.ts";
export {
  createStreamingImplementProvider, StreamingDispatchRegistry, StreamingImplementError,
  isStreamingFallbackEligible, mapStreamingUsage, DEFAULT_STREAMING_TIMEOUTS, DEFAULT_MAX_STREAM_CHARS,
} from "./routing/streaming-implement.ts";
export type {
  StreamingOutcomeCategory, StreamingDiagnostics, StreamingProgress, StreamingTimeouts,
  StreamingImplementOptions, StreamingUsage,
} from "./routing/streaming-implement.ts";
export type { LiteLLMEnv, LiteLLMOptions } from "./routing/litellm.ts";
export { LaneCircuitBreaker, CircuitOpenError } from "./routing/circuit-breaker.ts";
export type { CircuitBreakerOptions, CircuitBreakerState } from "./routing/circuit-breaker.ts";
export { assertLoopbackBaseUrl } from "./routing/model-routing.ts";
export { runCritiqueRuntimeCheck, checkLocalEndpoint, checkListening, checkModelFile, formatCritiqueRuntimeReport, HERETIC_MODEL_ALIAS, HERETIC_MODEL_FILE, HERETIC_MODEL_REPO } from "./routing/critique-runtime.ts";
export type { CritiqueRuntimeReport, EndpointCheck, ListeningCheck, ModelFileCheck } from "./routing/critique-runtime.ts";
export type { RouteDispatch, DispatchCaps } from "./lab/brokered-evolution.ts";
export { Forge } from "./forge/forge.ts";
export type { ForgeOptions, EditResult, DependencyReport } from "./forge/forge.ts";
export { CodebaseStore, indexRepository } from "./forge/index.ts";
export type { RepositoryAtlas, IndexResult, ContextPackage, EvidenceStatus, VerifiedSource, ClaimAudit, RetrievalResult, SymbolHit, TextHit } from "./forge/index.ts";
export { hybridRetrieve, composeContext, readVerifiedSource, auditClaims } from "./forge/index.ts";
export { createForgeRetrieval, describeForgeRetrieval } from "./forge/index.ts";
export type { ForgeRetrieval, ForgeRetrievalOptions, ForgeRetrievalStatus } from "./forge/index.ts";
export { MissionDirector, classifyFailure, runTenCycleFixture, runDirectedMission, outcomeFromMissionRun, promotePatch, resolveCommit } from "./mission/index.ts";
export type {
  MissionState, DecisionKind, FailureClass, EvidenceComponent, CandidateTarget,
  RankedTarget, CycleOutcome, CycleRecord, DecisionRecord, PromotionRecord, MissionRecord,
  TenCycleResult, DirectedMissionOptions, DirectedMissionResult, DirectedCycleResult,
  DirectedCycleContext, DirectedLabOptions, EvolutionMissionRequest,
} from "./mission/index.ts";
export * from "./operator/index.ts";
