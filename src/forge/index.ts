export { Forge } from "./forge.ts";
export type {
  ForgeOptions, EditResult, DependencyReport, ImpactReport,
  ApplyPatchResult, ApplyPatchFileResult, ConstructJournalEntryPublic, RollbackResult, SecurityFinding, SecurityScanResult, NpmScriptResult,
} from "./forge.ts";
export { parseUnifiedPatch, applyPatchToContent } from "./patch.ts";
export type { PatchFile, PatchHunk, PlannedFileChange } from "./patch.ts";
export { planTaskDag, readyTasks } from "./task-dag.ts";
export type { TaskSpec, PlannedTask, TaskPlan } from "./task-dag.ts";
export {
  LspClient, resolveLspConfig, checkLspAvailability, applyTextEdits, normalizeWorkspaceEdit, languageIdFor, uriToRepoRelative,
} from "./lsp.ts";
export type {
  LspServerKind, LspServerConfig, LspAvailability, LspPosition, LspRange, LspLocation, LspDiagnostic, LspTextEdit, LspWorkspaceEditPreview,
} from "./lsp.ts";
export { CodebaseStore } from "./store.ts";
export type { StoreStats, SymbolHit, TextHit, StoredChunk, StoredEdge, StoredFileRow } from "./store.ts";
export { indexRepository, gitHead } from "./indexer.ts";
export type { IndexOptions, IndexResult } from "./indexer.ts";
export { collectRepositoryFiles, buildAtlas, isTestFile } from "./atlas.ts";
export type { RepositoryAtlas, AtlasFile, AtlasModule, FileKind } from "./atlas.ts";
export { extractFileSymbols, detectLanguage } from "./languages.ts";
export type { IndexedSymbol, SymbolKind, FileExtraction } from "./languages.ts";
export { hybridRetrieve, cosine } from "./retrieve.ts";
export type { RetrievalHit, RetrievalResult, RetrieveOptions } from "./retrieve.ts";
export { readVerifiedSource, verifyIndexedSlice, auditClaims, parseCitation, safeRelativePath } from "./evidence.ts";
export type { EvidenceStatus, EvidenceItem, VerifiedSource, ClaimAudit } from "./evidence.ts";
export { composeContext, goalFiles, goalTokens } from "./context.ts";
export type { ContextPackage, ContextSlice } from "./context.ts";
export { createForgeRetrieval, describeForgeRetrieval } from "./retrieval-wiring.ts";
export type { ForgeRetrieval, ForgeRetrievalOptions, ForgeRetrievalStatus, ForgeRetrievalCounters, RetrievalAvailability } from "./retrieval-wiring.ts";
export {
  defaultStructuralBackend, registerStructuralBackend, structuralBackendFor,
  extractStructural, resolveReferences, summarizeStructural,
} from "./structural.ts";
export type {
  StructuralBackend, StructuralReference, StructuralExtraction,
  ResolvedReference, StructuralSummary,
} from "./structural.ts";
export { ProjectKnowledge } from "./knowledge.ts";
export type { KnowledgeFact, KnowledgeFactInput, KnowledgeKind } from "./knowledge.ts";
