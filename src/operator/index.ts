export { Workspace, DEFAULT_WORKSPACE_DIR } from "./workspace.ts";
export type { WorkspacePaths } from "./workspace.ts";
export { CONFIG_VERSION, CONFIG_FILENAME, defaultConfig, loadConfig, validateConfig, writeConfig } from "./config.ts";
export type { NightShiftConfig } from "./config.ts";
export { runDoctor, formatDoctorReport } from "./doctor.ts";
export type { DoctorCheck, DoctorReport, CheckStatus } from "./doctor.ts";
export { operatorStatus } from "./status.ts";
export type { OperatorStatus, MissionSummary } from "./status.ts";
export {
  brainSnapshot, contextForGoal, facts, impactOf, ingestRunLog, knowledgeStats,
  recordFact, searchSymbols, searchText, traceDependencies,
} from "./brain.ts";
export type { BrainSnapshot, IngestResult } from "./brain.ts";
export { createDashboard } from "./dashboard.ts";
export type { DashboardOptions, DashboardServer } from "./dashboard.ts";
export { executeOperatorCommand } from "./cli.ts";
export type { CommandResult } from "./cli.ts";
