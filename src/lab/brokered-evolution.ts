import { agent, createOmega, type ModelProvider, type ModelRequest } from "@future-agi/omega-core";
import type { SafetyBroker } from "../safety/broker.ts";
import { brokeredProvider, NIM_MODEL_PRICING, type ModelPricing } from "../crew/brokered-provider.ts";
import { DEFAULT_ROUTES, assertAllRoutesLiteLLM, type RouteBackend, type RoutePolicy, type RouteSet, type RouteStage } from "../routing/model-routing.ts";
import { createLiteLLMProvider, requireLiteLLMEnv } from "../routing/litellm.ts";
import {
  createStreamingImplementProvider,
  StreamingDispatchRegistry,
  StreamingImplementError,
  type StreamingProgress,
  type StreamingTimeouts,
} from "../routing/streaming-implement.ts";
import { LaneCircuitBreaker, type CircuitBreakerOptions } from "../routing/circuit-breaker.ts";
import { OMEGA_ROLE_BRIEFS, PEER_REVIEW_BRIEF, SYNTHESIS_BRIEF, CRITIC_RUBRICS, CRITIQUE_JSON_CONTRACT } from "./evolution-roles.ts";
import type { CritiqueFinding, FindingType } from "./critique-evidence.ts";
import { formatSynthesisEvidence, type SynthesisEvidenceSummary } from "./findings.ts";
import type { OmegaRole, OmegaProposal, PeerCritique, SynthesisOutput, SynthesisVariant } from "./evolution-rounds.ts";
import { OMEGA_ROLES } from "./evolution-rounds.ts";
import { IMPLEMENT_BRIEF, type ImplementationDraft } from "./candidate-implementer.ts";
import { implementBudgets, parseImplementOutput, implementEvidence } from "./implement-output.ts";

export interface BrokeredEvolution {
  propose: (role: OmegaRole, context: string) => Promise<Omit<OmegaProposal, "id" | "role">>;
  critique: (
    critic: OmegaRole,
    proposal: OmegaProposal,
    context: string,
    options?: { signal?: AbortSignal },
  ) => Promise<Omit<PeerCritique, "proposalId" | "criticRole">>;
  synthesize: (
    proposals: OmegaProposal[],
    critiques: PeerCritique[],
    context: string,
    summary?: SynthesisEvidenceSummary,
  ) => Promise<SynthesisOutput>;
  /** Convert a synthesis variant into a unified diff (one model call, strict parse). */
  implement: (prompt: string, variant: SynthesisVariant, options?: { attempt: number; fallback: boolean }) => Promise<ImplementationDraft>;
}

const FINDING_TYPES = new Set<FindingType>(["design", "performance", "reliability", "simplicity", "security", "other"]);

const EXTRACTORS = {
  object: (text: string): unknown => {
    const start = text.indexOf("{");
    if (start === -1) throw new Error("no JSON object in model output");
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return JSON.parse(text.slice(start, i + 1));
      }
    }
    throw new Error("no complete JSON object in model output");
  },
};

/** Model answers are a string or text parts; anything else is empty text. */
function responseText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      parts.push(String((part as { text?: unknown }).text ?? ""));
    }
  }
  return parts.join("");
}

const asString = (v: unknown, field: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`invalid ${field}: expected non-empty string`);
  return v;
};
const asStringArray = (v: unknown, field: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`invalid ${field}: expected string[]`);
  return v as string[];
};

const FATAL_BROKER_RE = /hard stop|budget|reservation|kill switch|preflight/i;

function fatal(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(message) as Error & { fatal?: boolean };
  if (FATAL_BROKER_RE.test(message)) wrapped.fatal = true;
  return wrapped;
}

function parseProposal(raw: unknown, context = ""): Omit<OmegaProposal, "id" | "role"> {
  const o = raw as Record<string, unknown>;
  // A role may explicitly decline: concrete, honest "no change justified".
  if (o?.decline === true) {
    return {
      summary: typeof o.reason === "string" && o.reason.trim() ? o.reason : "no change justified",
      changes: [],
      risks: [],
      evidenceRefs: [],
      declined: true,
      declineReason: typeof o.reason === "string" ? o.reason : "no change justified",
    };
  }
  const changes = Array.isArray(o?.changes) ? o.changes : null;
  if (!changes) throw new Error("proposal.changes must be an array");
  const parsedChanges = changes.map((c, i) => {
    const cc = c as Record<string, unknown>;
    return { path: asString(cc?.path, `changes[${i}].path`), description: asString(cc?.description, `changes[${i}].description`) };
  });
  if (parsedChanges.length === 0) throw new Error("proposal.changes must not be empty (or decline explicitly with {\"decline\": true, \"reason\": string})");
  // Hallucinated paths are not evidence. Every changed path must be named
  // in the mission context the role was actually given (proven live
  // 2026-12-22: invented src/gateway/*.ts and *.go paths).
  if (context) {
    for (const change of parsedChanges) {
      if (!context.includes(change.path)) {
        throw new Error(`proposal path not in mission context: ${change.path} (use only files named in the context, or decline)`);
      }
    }
  }
  return {
    summary: asString(o.summary, "summary"),
    changes: parsedChanges,
    risks: asStringArray(o.risks ?? [], "risks"),
    evidenceRefs: asStringArray(o.evidenceRefs ?? [], "evidenceRefs"),
  };
}

function parseCritique(raw: unknown, critic: OmegaRole): Omit<PeerCritique, "proposalId" | "criticRole"> {
  const o = raw as Record<string, unknown>;
  const verdict = o?.verdict;
  if (verdict !== "support" && verdict !== "challenge" && verdict !== "reject") {
    throw new Error("critique.verdict must be support|challenge|reject");
  }
  const out: Omit<PeerCritique, "proposalId" | "criticRole"> = {
    weaknesses: asStringArray(o.weaknesses ?? [], "weaknesses"),
    missingConsiderations: asStringArray(o.missingConsiderations ?? [], "missingConsiderations"),
    citations: asStringArray(o.citations ?? [], "citations"),
    verdict,
  };
  if (o.suggestedVerification !== undefined) out.suggestedVerification = asStringArray(o.suggestedVerification, "suggestedVerification");
  if (o.confidence !== undefined) {
    if (typeof o.confidence !== "number" || !Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1) {
      throw new Error("critique.confidence must be a number in [0, 1]");
    }
    out.confidence = o.confidence;
  }
  if (o.speculative !== undefined) {
    if (typeof o.speculative !== "boolean") throw new Error("critique.speculative must be a boolean");
    out.speculative = o.speculative;
  }
  if (o.findings !== undefined) {
    if (!Array.isArray(o.findings)) throw new Error("critique.findings must be an array");
    out.findings = o.findings.map((f, i) => {
      const ff = f as Record<string, unknown>;
      const description = asString(ff?.description, `findings[${i}].description`).trim();
      if (!description) throw new Error(`findings[${i}].description must not be empty`);
      const typeRaw = ff.type === undefined ? "other" : asString(ff.type, `findings[${i}].type`);
      if (!FINDING_TYPES.has(typeRaw as FindingType)) {
        throw new Error(`findings[${i}].type must be one of design|performance|reliability|simplicity|security|other`);
      }
      const finding: CritiqueFinding = {
        id: "",
        description,
        sourceCritic: critic,
        source: "explicit",
        type: typeRaw as FindingType,
        citations: ff.citations === undefined ? [] : asStringArray(ff.citations, `findings[${i}].citations`),
        // Model-supplied classification/evidence are never read: placeholders
        // are overwritten by the orchestrator after repository evidence audit.
        classification: "HYPOTHESIS",
        evidence: [],
      };
      if (ff.suggestedVerification !== undefined) {
        finding.suggestedVerification = asStringArray(ff.suggestedVerification, `findings[${i}].suggestedVerification`);
      }
      return finding;
    });
  }
  return out;
}

function parseSynthesis(raw: unknown, originals: OmegaProposal[]): SynthesisOutput {
  const o = raw as Record<string, unknown>;
  const variants = Array.isArray(o?.variants) ? o.variants : null;
  if (!variants) throw new Error("synthesis.variants must be an array");
  const kinds = new Set(["standalone", "synthesized", "minimal-risk", "high-impact"]);
  return {
    variants: variants.map((v, i) => {
      const vv = v as Record<string, unknown>;
      const kind = asString(vv?.kind, `variants[${i}].kind`) as SynthesisOutput["variants"][number]["kind"];
      if (!kinds.has(kind)) throw new Error(`invalid variant kind: ${kind}`);
      return {
        kind,
        description: asString(vv.description, `variants[${i}].description`),
        parentProposalIds: asStringArray(vv.parentProposalIds ?? [], `variants[${i}].parentProposalIds`),
        retained: asStringArray(vv.retained ?? [], `variants[${i}].retained`),
        discarded: asStringArray(vv.discarded ?? [], `variants[${i}].discarded`),
        combined: asStringArray(vv.combined ?? [], `variants[${i}].combined`),
        rationale: asString(vv.rationale, `variants[${i}].rationale`),
      };
    }),
    // Originals are always preserved verbatim by construction, never taken from the model.
    originals,
  };
}

/**
 * Wires the five evolution roles to a brokered model provider. Every call
 * goes through the safety broker; spend is bounded by the broker reservation.
 * Output is parsed strictly and never trusted without validation.
 */
export interface RouteDecision {
  stage: DispatchStage;
  backend: RouteBackend;
  model: string;
  account: string;
  maxOutputTokens: number;
}

export const DEFAULT_IMPLEMENT_TIMEOUT_MS = 180_000;

export type ImplementOutcomeCategory =
  | "success"
  | "empty"
  | "EMPTY_IMPLEMENTATION"
  | "refusal"
  | "truncated"
  | "invalid_json"
  | "invalid_schema"
  | "invalid_patch"
  | "timeout"
  | "provider_error"
  | "broker_hard_stop"
  // Streaming implement transport outcomes (2026-12-24). "timeout" above is
  // the legacy injected-transport category; the streaming transport reports
  // which deadline actually fired.
  | "idle_timeout"
  | "connect_timeout"
  | "ttft_timeout"
  | "partial_disconnect"
  | "output_cap"
  | "cancelled";

/**
 * Categories that earn the one explicit fallback attempt: terminal outcomes
 * where the upstream call is finished or aborted by us. partial_disconnect
 * (upstream state unknown) and cancelled (caller asked to stop) are never
 * silently restarted.
 */
export const IMPLEMENT_FALLBACK_CATEGORIES: ReadonlySet<ImplementOutcomeCategory> = new Set([
  "timeout",
  "truncated",
  "provider_error",
  "idle_timeout",
  "connect_timeout",
  "ttft_timeout",
  "output_cap",
]);

/** Per-call implementation diagnostics recorded as evidence. Never contains the response body. */
export interface ImplementCallDiagnostic {
  stage: "implement";
  variantKind: string;
  backend: RouteBackend;
  model: string;
  account: string;
  servedModel?: string;
  latencyMs: number;
  /** Raw text length in characters (never the raw text itself). */
  contentChars: number;
  finishReason?: string;
  refusal?: string;
  category: ImplementOutcomeCategory;
  outcome: "success" | "error";
  patchChars?: number;
  error?: string;
  /** Streaming transport correlation/idempotency ID for this dispatch. */
  correlationId?: string;
  /** Reasoning chars streamed before the terminal outcome (never the text). */
  reasoningChars?: number;
  /** SHA-256 of the assembled content (never the content itself). */
  contentSha256?: string;
  fallbackEligible?: boolean;
  /** Provider-reported usage as mapped for broker accounting. */
  usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number };
}

type TaggedError = Error & {
  category?: ImplementOutcomeCategory;
  retryable?: boolean;
  fatal?: boolean;
  excerpt?: string;
  correlationId?: string;
  fallbackEligible?: boolean;
};

function taggedError(category: ImplementOutcomeCategory, message: string, options: { retryable?: boolean; fatal?: boolean } = {}): TaggedError {
  const error = new Error(message) as TaggedError;
  error.category = category;
  if (options.retryable !== undefined) error.retryable = options.retryable;
  if (options.fatal === true) error.fatal = true;
  return error;
}

export function isTimeoutFailureMessage(message: string): boolean {
  return /aborted due to timeout|timed?\s?out|idle limit|firstByteTimeout|stream stalled|received nothing for \d+ ms|no first byte/i.test(message);
}

function isTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  const code = (error as { code?: unknown } | null)?.code;
  return name === "TimeoutError" || code === "MODEL_STREAM_STALLED" || isTimeoutFailureMessage(message);
}

function extractFinishReason(response: { raw?: unknown; metadata?: unknown; truncation?: unknown }): string | undefined {
  const raw = response.raw as { choices?: Array<{ finish_reason?: unknown }> } | null | undefined;
  const fromChoices = raw?.choices?.[0]?.finish_reason;
  if (typeof fromChoices === "string" && fromChoices) return fromChoices;
  const metadata = response.metadata as { finishReason?: unknown } | null | undefined;
  if (typeof metadata?.finishReason === "string" && metadata.finishReason) return metadata.finishReason;
  if (response.truncation) return "truncated";
  return undefined;
}

function servedModelOf(response: { metadata?: unknown; raw?: unknown }): string | undefined {
  const metadata = response.metadata as { servedModel?: unknown } | null | undefined;
  if (typeof metadata?.servedModel === "string" && metadata.servedModel) return metadata.servedModel;
  const raw = response.raw as { model?: unknown } | null | undefined;
  return typeof raw?.model === "string" && raw.model ? raw.model : undefined;
}

function isTruncated(finishReason: string | undefined, response: { truncation?: unknown }): boolean {
  if (response.truncation) return true;
  return finishReason === "length" || finishReason === "max_tokens" || finishReason === "max_output_tokens";
}

export interface RouteDispatch {
  seq: number;
  stage: DispatchStage;
  /** Omega agent id that requested the call (per-role cap attribution). */
  agentId: string;
  backend: RouteDecision["backend"];
  model: string;
  account: string;
  maxOutputTokens: number;
  at: string;
  outcome: "attempt" | "success" | "error";
  error?: string;
}

/**
 * Hard dispatch caps for one brokered-evolution instance (one mission).
 * A role's Omega run can loop model turns internally; without a cap a
 * single proposal stage burned 86 dispatches / 344,687 tokens live
 * (2026-12-22) and produced zero proposals. Caps are enforced before
 * dispatch — a capped call never reaches the broker or the provider —
 * and every cap refusal is emitted through onDispatch as an error event.
 */
/** Stages that dispatch through a provider: routed stages plus the implementation stage. */
export type DispatchStage = RouteStage | "implement";

export interface DispatchCaps {
  /** Max provider dispatches per (stage, agent) pair. */
  perRole?: Partial<Record<DispatchStage, number>>;
  /** Max provider dispatches per stage across all roles. */
  perStage?: Partial<Record<DispatchStage, number>>;
}

export const DEFAULT_DISPATCH_CAPS: Required<{ perRole: Record<DispatchStage, number>; perStage: Record<DispatchStage, number> }> = {
  // proposal: initial + repair, across the rounds-level retry (2x2).
  // critique: one critic reviews up to 4 proposals, 2 dispatches each.
  // synthesis: initial + repair, each may consume an Omega continuation
  // turn (proven live 2026-12-22: the repair run attempted a 3rd dispatch
  // and the 2-cap killed synthesis after critique completed 20/20).
  // implement: 4 variants x (initial + repair) = 8 total. The implementation
  // call is a single direct provider turn (no Omega continuation loop), so
  // one dispatch is one model call.
  perRole: { proposal: 4, critique: 8, synthesis: 4, implement: 12 },
  // proposal: 5 roles x per-role cap. critique: 5 active x 4 critics
  // = 20 initial calls plus headroom for up to 8 repairs, so one
  // repaired critique cannot starve a later critic of its first call.
  perStage: { proposal: 20, critique: 28, synthesis: 4, implement: 12 },
};

/**
 * Compact critique projection for the synthesis prompt.
 *
 * The synthesis stage needs every critic's verdict, weaknesses, missing
 * considerations, verified citations, confidence/speculation flags and each
 * finding's description/type/citations/classification. It does NOT need the
 * orchestrator's bookkeeping: finding hash ids, sourceCritic/source/proposalId
 * copies, or per-citation evidence ledgers (content hashes, generation and
 * commit repeated on every finding). Live prompts carried ~52k chars of that
 * bookkeeping for 20 critiques; dropping it preserves every semantic field
 * while shrinking the synthesis prompt. The validator, evidence summary and
 * stored critiques are unchanged.
 */
export function compactCritiquesForSynthesis(critiques: PeerCritique[]): Array<Record<string, unknown>> {
  return critiques.map((critique) => {
    // The orchestrator copies every weakness/missingConsideration into
    // `findings` (source weakness|missingConsideration). Sending both copies
    // doubled the synthesis payload; keep the finding entry (with its type
    // and classification) and send only list items no finding already states.
    const findingTexts = new Set((critique.findings ?? []).map((finding) => finding.description));
    const weaknesses = critique.weaknesses.filter((item) => !findingTexts.has(item));
    const missingConsiderations = critique.missingConsiderations.filter((item) => !findingTexts.has(item));
    return {
      proposalId: critique.proposalId,
      criticRole: critique.criticRole,
      verdict: critique.verdict,
      ...(weaknesses.length ? { weaknesses } : {}),
      ...(missingConsiderations.length ? { missingConsiderations } : {}),
      citations: critique.citations,
      ...(critique.suggestedVerification?.length ? { suggestedVerification: critique.suggestedVerification } : {}),
      ...(critique.confidence !== undefined ? { confidence: critique.confidence } : {}),
      ...(critique.speculative !== undefined ? { speculative: critique.speculative } : {}),
      ...(critique.findings?.length
        ? {
          findings: critique.findings.map((finding) => ({
            description: finding.description,
            source: finding.source,
            type: finding.type,
            classification: finding.classification,
            citations: finding.citations,
            ...(finding.suggestedVerification?.length ? { suggestedVerification: finding.suggestedVerification } : {}),
            ...(finding.independentVerification ? { independentVerification: finding.independentVerification } : {}),
          })),
        }
        : {}),
    };
  });
}

export function createBrokeredEvolution(options: {
  broker: SafetyBroker;
  cwd: string;
  /**
   * Test/bootstrap seam standing in for the LiteLLM proxy transport: either
   * one provider used for every lane, or a factory called per route. Routes
   * still must be litellm routes and every dispatch is still broker-wrapped,
   * capped, and circuit-broken. Production leaves this unset, in which case
   * construction runs the fail-closed LiteLLM env preflight
   * (LITELLM_BASE_URL + LITELLM_API_KEY + lint-clean proxy config) and builds
   * a real proxy provider per route. There is no direct-provider option.
   */
  litellmTransport?: ModelProvider | ((route: RoutePolicy, stage: DispatchStage) => ModelProvider);
  /** Environment for the LiteLLM preflight and proxy key. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: replaces the Omega round-trip. Production leaves this unset. */
  runAgent?: (role: string, input: string, signal?: AbortSignal) => Promise<string>;
  /** Stage routing table. Defaults to DEFAULT_ROUTES (LiteLLM aliases for all stages). */
  routes?: RouteSet;
  /** Overrides LITELLM_BASE_URL from the environment (still requires the proxy key). */
  litellmBaseUrl?: string;
  /** Per-lane circuit breaker tuning. Defaults: 3 consecutive failures, 60s cooldown. */
  circuitBreaker?: CircuitBreakerOptions;
  /** Called once per stage at construction with the resolved routing decision. */
  onRouteDecision?: (decision: RouteDecision) => void;
  /**
   * Called (and awaited) around every provider dispatch, with the selected
   * route and the dispatch outcome. Failure to record aborts the dispatch —
   * an unrecorded call must never reach a provider.
   */
  onDispatch?: (dispatch: RouteDispatch) => void | Promise<void>;
  /** Hard per-role / per-stage dispatch caps. Defaults to DEFAULT_DISPATCH_CAPS. */
  dispatchCaps?: DispatchCaps;
  /**
   * Per-call diagnostics for the implementation stage (model identity,
   * latency, response length, finish reason, refusal, failure category).
   * Never receives the raw response text.
   */
  onImplementCall?: (diagnostic: ImplementCallDiagnostic) => void | Promise<void>;
  /**
   * Idle deadline for one implementation provider call in ms (default
   * DEFAULT_IMPLEMENT_TIMEOUT_MS = 180000). A stalled call aborts once and
   * is not retried; the 300000 ms transport default is never waited out twice.
   */
  implementTimeoutMs?: number;
  /**
   * Streaming implement transport tuning (production path only; an injected
   * litellmTransport keeps the legacy single-deadline behavior). Distinct
   * connect/TTFT/idle deadlines replace the old overall timeout: a long
   * reasoning pause with heartbeats survives, a genuine stall fails on the
   * idle deadline. Defaults: connect 15s, TTFT and idle = implementTimeoutMs.
   */
  implementStreaming?: {
    timeouts?: StreamingTimeouts;
    maxStreamChars?: number;
    onProgress?: (progress: StreamingProgress) => void;
    /** Test seam: replaces global fetch for the streaming transport. */
    fetchFn?: typeof fetch;
  };
}): BrokeredEvolution {
  const { broker, cwd } = options;
  const routes = options.routes ?? DEFAULT_ROUTES;
  // Definitive router: no lane may skip the proxy, including route sets
  // built programmatically instead of through parseRoutes.
  assertAllRoutesLiteLLM(routes);
  const env = options.env ?? process.env;
  const breaker = new LaneCircuitBreaker(options.circuitBreaker);
  // Set by the startup preflight below, after pricing validation.
  let litellmBaseUrl = options.litellmBaseUrl ?? env.LITELLM_BASE_URL ?? "http://127.0.0.1:4000";
  // One lifecycle registry shared by the implement provider and its
  // fallback provider: fallback eligibility exists only after a terminal
  // outcome, and one correlation ID claims at most one fallback.
  const implementTimeoutMs = (() => {
    const raw = options.implementTimeoutMs ?? Number(process.env.NIGHT_SHIFT_IMPLEMENT_TIMEOUT_MS);
    const value = Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : DEFAULT_IMPLEMENT_TIMEOUT_MS;
    return value;
  })();
  const streamingRegistry = new StreamingDispatchRegistry();
  const transportFor = (route: RoutePolicy, stage: DispatchStage): ModelProvider => {
    const injected = options.litellmTransport;
    if (injected) return typeof injected === "function" ? injected(route, stage) : injected;
    if (stage === "implement") {
      // Implement ONLY streams; proposal/critique/synthesis keep the
      // non-streaming provider below, unchanged.
      return createStreamingImplementProvider({
        baseUrl: litellmBaseUrl,
        route,
        env,
        registry: streamingRegistry,
        timeouts: {
          connectMs: options.implementStreaming?.timeouts?.connectMs,
          ttftMs: options.implementStreaming?.timeouts?.ttftMs ?? implementTimeoutMs,
          idleMs: options.implementStreaming?.timeouts?.idleMs ?? implementTimeoutMs,
        },
        ...(options.implementStreaming?.maxStreamChars !== undefined
          ? { maxStreamChars: options.implementStreaming.maxStreamChars }
          : {}),
        ...(options.implementStreaming?.onProgress
          ? { onProgress: options.implementStreaming.onProgress }
          : {}),
        ...(options.implementStreaming?.fetchFn
          ? { fetchFn: options.implementStreaming.fetchFn }
          : {}),
      });
    }
    return createLiteLLMProvider({ baseUrl: litellmBaseUrl, route, env });
  };
  const ids = Object.fromEntries(OMEGA_ROLES.map((r) => [r, `omega-${r}`])) as Record<OmegaRole, string>;
  // Per-stage providers from the routing table; every route still goes
  // through the broker. LiteLLM is a routing/adapter layer, never a spend
  // authority.
  const pricingFor = (stage: RouteStage, routeOverride?: RoutePolicy): ModelPricing => {
    const route = routeOverride ?? routes[stage];
    if (route.pricing) {
      return {
        inputUsdPerToken: route.pricing.inputUsdPerToken,
        outputUsdPerToken: route.pricing.outputUsdPerToken,
        reasoningUsdPerToken: route.pricing.reasoningUsdPerToken ?? route.pricing.outputUsdPerToken,
      };
    }
    const known = NIM_MODEL_PRICING[route.model];
    if (known) return known;
    throw new Error(`no pricing for routed model ${route.model} (${stage}); add pricing to the route table — the broker will not guess`);
  };
  // Every lane must be priced before anything is constructed: an unpriced
  // lane is an unmetered lane, and the broker will not guess a rate.
  pricingFor("proposal"); pricingFor("critique"); pricingFor("synthesis");
  if (routes.implement) pricingFor("synthesis", routes.implement);
  if (routes.implementFallback) pricingFor("synthesis", routes.implementFallback);
  // Fail closed at startup when the proxy is not configured (base URL, key,
  // lint-clean config). An injected transport is the documented
  // test/bootstrap seam and skips preflight; production never does.
  if (!options.litellmTransport) {
    litellmBaseUrl = requireLiteLLMEnv(
      options.litellmBaseUrl ? { ...env, LITELLM_BASE_URL: options.litellmBaseUrl } : env,
    ).baseUrl;
  }
  const caps = {
    perRole: { ...DEFAULT_DISPATCH_CAPS.perRole, ...options.dispatchCaps?.perRole },
    perStage: { ...DEFAULT_DISPATCH_CAPS.perStage, ...options.dispatchCaps?.perStage },
  };
  for (const [kind, table] of Object.entries(caps)) {
    for (const [stage, cap] of Object.entries(table)) {
      if (!Number.isSafeInteger(cap) || cap < 1) {
        throw new Error(`dispatch cap ${kind}.${stage} must be a positive safe integer, got ${cap}`);
      }
    }
  }
  let dispatchSeq = 0;
  const stageDispatches = new Map<DispatchStage, number>();
  const roleDispatches = new Map<string, number>();
  const instrument = (stage: DispatchStage, routeStage: RouteStage, raw: ModelProvider, routeOverride?: RoutePolicy): ModelProvider => {
    const route = routeOverride ?? routes[routeStage];
    return {
      ...raw,
      supports: raw.supports,
      async generate(request: Parameters<ModelProvider["generate"]>[0]): ReturnType<ModelProvider["generate"]> {
        const agentId = request.agent?.id || `evolution-${stage}`;
        const roleKey = `${stage}:${agentId}`;
        const roleCount = roleDispatches.get(roleKey) ?? 0;
        const stageCount = stageDispatches.get(stage) ?? 0;
        const seq = ++dispatchSeq;
        const base = { seq, stage, agentId, backend: route.backend, model: route.model, account: route.account, maxOutputTokens: route.maxOutputTokens, at: new Date().toISOString() };
        const capError =
          roleCount >= caps.perRole[stage]
            ? `dispatch cap exceeded: ${roleKey} already used ${roleCount}/${caps.perRole[stage]} dispatches; refusing further provider calls for this role`
            : stageCount >= caps.perStage[stage]
              ? `dispatch cap exceeded: stage ${stage} already used ${stageCount}/${caps.perStage[stage]} dispatches; refusing further provider calls for this stage`
              : null;
        const lane = `${route.account}:${route.model}`;
        try {
          breaker.assertClosed(lane);
        } catch (error) {
          // Open lane: refuse before caps, broker reservation, or proxy call.
          await options.onDispatch?.({ ...base, outcome: "error", error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
        if (capError) {
          // Fail closed before dispatch: no broker reservation, no provider
          // call. The refusal itself is evidence and is recorded first.
          await options.onDispatch?.({ ...base, outcome: "error", error: capError });
          throw new Error(capError);
        }
        roleDispatches.set(roleKey, roleCount + 1);
        stageDispatches.set(stage, stageCount + 1);
        await options.onDispatch?.({ ...base, outcome: "attempt" });
        try {
          const response = await raw.generate(request);
          breaker.recordSuccess(lane);
          await options.onDispatch?.({ ...base, outcome: "success" });
          return response;
        } catch (error) {
          breaker.recordFailure(lane);
          await options.onDispatch?.({ ...base, outcome: "error", error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    };
  };
  const stageProvider = (stage: RouteStage): ModelProvider => {
    const route = routes[stage];
    // Fail before constructing anything if we cannot price this route.
    const pricing = pricingFor(stage);
    // The proxy is the only transport. A local model arrives here as the
    // ns-local-critique alias, broker-metered at explicit zero USD.
    const raw = transportFor(route, stage);
    options.onRouteDecision?.({ stage, backend: route.backend, model: route.model, account: route.account, maxOutputTokens: route.maxOutputTokens });
    // Instrument (dispatch caps + evidence) wraps the brokered provider,
    // so a cap refusal fails closed before any broker reservation exists.
    // The reverse order charged a full 50,842-token reservation for a
    // cap-refused synthesis call that never reached the provider
    // (live 2026-12-22).
    return instrument(stage, stage, brokeredProvider(raw, broker, `evolution-${stage}`, { maxOutputTokens: route.maxOutputTokens, pricing }));
  };
  const proposalProvider = stageProvider("proposal");
  const critiqueProvider = stageProvider("critique");
  const synthProvider = stageProvider("synthesis");
  // The implementation stage reuses the synthesis route's backend/model (no
  // separate route entry yet) with its own dispatch bookkeeping and cap.
  const makeImplementProvider = (route: RoutePolicy): ModelProvider => {
    const pricing = pricingFor("synthesis", route);
    const raw = transportFor(route, "implement");
    options.onRouteDecision?.({ stage: "implement", backend: route.backend, model: route.model, account: route.account, maxOutputTokens: route.maxOutputTokens });
    return instrument("implement", "synthesis", brokeredProvider(raw, broker, "evolution-implement", { maxOutputTokens: route.maxOutputTokens, pricing }), route);
  };
  const implementProvider = makeImplementProvider(routes.implement ?? routes.synthesis);
  // The explicit fallback lane is always constructed from its route (same
  // pool, priced, broker-metered, own circuit-breaker lane) so a timeout
  // fallback can never become an unmetered substitution.
  const implementFallbackProvider = routes.implementFallback
    ? makeImplementProvider(routes.implementFallback)
    : undefined;

  const implementSpec: ModelRequest["agent"] = {
    id: "implement-engineer",
    name: "implement-engineer",
    // Plain-diff contract (implement-output.ts): the system instruction must
    // not contradict it by demanding JSON, which the parser rejects.
    instructions: `${IMPLEMENT_BRIEF} Respond with ONLY the SUMMARY line and plain unified diff from the task contract. No JSON, no prose, no fences.`,
    model: implementProvider.id,
    tools: [],
    handoffs: [],
    reasoningEffort: "low",
    description: "implementation engineer",
  };

  const runAgent = options.runAgent ?? (() => {
    const mk = (stage: "proposal" | "critique" | "synthesis", id: string, instructions: string) =>
      agent({
        id: `${stage}-${id}`,
        name: `${stage}-${id}`,
        instructions,
        model: { proposal: proposalProvider, critique: critiqueProvider, synthesis: synthProvider }[stage].id,
        tools: [],
        handoffs: [],
        // Bound reasoning burn; the JSON answer is short and the context
        // is already curated. Unbounded reasoning truncated live runs.
        reasoningEffort: "low",
        description: instructions.slice(0, 200),
      });
    const proposalAgents = OMEGA_ROLES.map((role) =>
      mk("proposal", ids[role], `${OMEGA_ROLE_BRIEFS[role]} Respond with ONLY a JSON object, no prose.`),
    );
    const critiqueAgents = OMEGA_ROLES.map((role) =>
      mk("critique", ids[role], `${PEER_REVIEW_BRIEF} Respond with ONLY a JSON object, no prose.`),
    );
    const synthAgents = [mk("synthesis", "synth", `${SYNTHESIS_BRIEF} Respond with ONLY a JSON object, no prose.`)];
    // The implementation stage does NOT run through an Omega agent loop: a
    // single provider turn (below) answers the JSON diff. Omega's continuation
    // turn after a truncated answer billed a second dispatch that then stalled
    // for 8 minutes live (2026-12-23).
    // Bounded turns and no transport retries: these agents answer one JSON
    // object and have no tools. Omega's defaults (8 turns, retrying model
    // calls) let a single role loop dispatches unbounded; the dispatch
    // caps above are the hard boundary, this keeps normal runs at 1 call.
    // askAgents: Omega offers ask_agent delegation tools by default when
    // multiple agents are registered; roles then delegate to each other
    // instead of answering (the live dispatch loop). These roles are
    // independent by design — no delegation, no tools.
    // maxTurns 1: a second Omega turn re-sends history and burns a
    // second dispatch per call; live 2026-12-22 critiques used up to 4
    // dispatches each and died on turn-2 length truncation. The explicit
    // repair call in propose/critique/synthesize is the only retry.
    const bounded = { maxTurns: 1, modelRetry: false, askAgents: false } as const;
    const apps = {
      proposal: createOmega({ agents: proposalAgents, providers: [proposalProvider], defaultAgent: `proposal-${ids.architect}`, ...bounded }),
      critique: createOmega({ agents: critiqueAgents, providers: [critiqueProvider], defaultAgent: `critique-${ids.architect}`, ...bounded }),
      synthesis: createOmega({ agents: synthAgents, providers: [synthProvider], defaultAgent: "synthesis-synth", ...bounded }),
    };
    return async (role: string, input: string, signal?: AbortSignal): Promise<string> => {
      const [stage, rest] = role.split(":", 2);
      const agentId = stage === "synthesis" ? "synthesis-synth" : `${stage}-${rest}`;
      const app = apps[stage as keyof typeof apps];
      if (!app) throw new Error(`unknown evolution stage: ${stage}`);
      // The signal travels through Omega's run into ModelRequest.signal and
      // down to the provider fetch/broker reservation, so an aborted critique
      // job actually cancels its HTTP request.
      const output = await app.run(agentId, input, { maxHandoffs: 0, ...(signal ? { signal } : {}) });
      const content = output.content;
      return typeof content === "string"
        ? content
        : content.filter((p) => p.type === "text").map((p) => p.text).join("");
    };
  })();

  const call = async (stage: "proposal" | "critique" | "synthesis", prompt: string, roleKey?: OmegaRole, signal?: AbortSignal): Promise<unknown> => {
    const key = stage === "synthesis" ? "synthesis" : `${stage}:${ids[roleKey ?? "architect"]}`;
    let text: string;
    try {
      text = await runAgent(key, prompt, signal);
    } catch (error) {
      throw fatal(error);
    }
    try {
      return EXTRACTORS.object(text);
    } catch (error) {
      throw fatal(error);
    }
  };

  // Last streaming correlation ID per variant kind, so a fallback dispatch
  // can claim against the terminal outcome that earned it (duplicate
  // fallback guard). Injected-transport calls have no correlation ID.
  const lastImplementCorrelation = new Map<string, string>();
  const fallbackUsedFor = new Set<string>();

  return {
    propose: async (role, context) => {
      const prompt = `MISSION CONTEXT:\n${context}\n\nPropose your solution as JSON. Every changes path MUST be a file named in the MISSION CONTEXT above; invented paths are rejected. If you can name a concrete change, return {"summary":string,"changes":[{"path":string,"description":string}],"risks":string[],"evidenceRefs":string[]} with a NON-EMPTY changes array. If genuinely nothing is worth changing, return {"decline":true,"reason":string} — do not invent changes.`;
      try {
        return parseProposal(await call("proposal", prompt, role), context);
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal) throw error;
        // Repair must carry the original prompt: after a provider stall the
        // context-free repair made every role decline for lack of mission
        // context (proven live 2026-12-22, quorum 0/5).
        const repair = `Your previous attempt failed or was invalid: ${(error as Error).message}\n\nOriginal task, in full:\n${prompt}\n\nReply with ONLY the corrected JSON object for that task. Either a complete proposal with a non-empty changes array, or {"decline":true,"reason":string}. No prose.`;
        return parseProposal(await call("proposal", repair, role), context);
      }
    },
    critique: async (critic, proposal, context, options) => {
      const signal = options?.signal;
      // PEER_REVIEW_BRIEF is already in the critic agent's instructions
      // (system message); repeating it in the user prompt billed ~450 chars
      // on every one of 20 critique calls for no new instruction.
      const prompt = `${CRITIC_RUBRICS[critic]}\n\nCONTEXT:\n${context}\n\nPROPOSAL (${proposal.role}):\n${JSON.stringify(proposal)}\n\n${CRITIQUE_JSON_CONTRACT}`;
      try {
        return parseCritique(await call("critique", prompt, critic, signal), critic);
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal) throw error;
        // A cancelled or timed-out request is not repaired: retrying a call
        // whose signal is already aborted would just burn another dispatch.
        if (signal?.aborted) throw error;
        const repair = `Your previous attempt failed or was invalid: ${(error as Error).message}\n\nRemember: "citations" and each finding's "citations" MUST be JSON arrays of strings like ["src/evidence/run-log.ts"] (never a single string or objects); verdict must be support|challenge|reject; confidence a number in [0,1]; speculative a boolean; never include classifications.\n\nOriginal task, in full:\n${prompt}\n\nReply with ONLY the corrected JSON object. No prose.`;
        return parseCritique(await call("critique", repair, critic, signal), critic);
      }
    },
    synthesize: async (proposals, critiques, context, summary) => {
      const evidenceBlock = summary ? `\n\n${formatSynthesisEvidence(summary)}` : "";
      const parentIds = proposals.map((p) => p.id).join(", ");
      const prompt = `${SYNTHESIS_BRIEF}\n\nCONTEXT:\n${context}${evidenceBlock}\n\nPROPOSALS:\n${JSON.stringify(proposals)}\n\nCRITIQUES (compact; classifications are orchestrator-assigned):\n${JSON.stringify(compactCritiquesForSynthesis(critiques))}\n\nRespond as JSON: {"variants":[{"kind":"standalone"|"synthesized"|"minimal-risk"|"high-impact","description":string,"parentProposalIds":string[],"retained":string[],"discarded":string[],"combined":string[],"rationale":string}]}. Exactly 4 variants, one per kind. parentProposalIds MUST be drawn from: ${parentIds} (at least one per variant). Keep it compact so the JSON fits the output cap: description and rationale at most 240 characters each; retained, discarded and combined at most 3 items each, at most 80 characters per item. No prose outside the JSON object.`;
      try {
        return parseSynthesis(await call("synthesis", prompt), proposals);
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal) throw error;
        const repair = `Your previous attempt failed or was invalid: ${(error as Error).message}\n\nOriginal task, in full:\n${prompt}\n\nReply with ONLY the corrected JSON object for that synthesis task, parentProposalIds drawn from: ${proposals.map((p) => p.id).join(", ")}. No prose.`;
        try {
          return parseSynthesis(await call("synthesis", repair), proposals);
        } catch (repairError) {
          // Preserve the first failure: without it the run log shows only
          // the repair symptom and the root cause is undiagnosable.
          throw new Error(`synthesis failed: first attempt: ${(error as Error).message}; repair: ${(repairError as Error).message}`);
        }
      }
    },
    implement: async (prompt, variant, implementOptions) => {
      // One direct provider turn per call: the caller (evolution rounds) owns
      // the single repair attempt, so a JSON parse failure and an unapplicable
      // diff share one bounded loop and one dispatch cap. No Omega agent loop
      // (its continuation turn billed a second dispatch that stalled live).
      const useFallback = implementOptions?.fallback === true;
      const route = useFallback && routes.implementFallback ? routes.implementFallback : (routes.implement ?? routes.synthesis);
      const activeProvider = useFallback ? implementFallbackProvider : implementProvider;
      if (!activeProvider) {
        throw taggedError("provider_error", "implement fallback requested but no implementFallback route is configured; refusing unmetered substitution", { retryable: false });
      }
      const baseDiag = {
        stage: "implement" as const,
        variantKind: variant.kind,
        backend: route.backend,
        model: route.model,
        account: route.account,
      };
      if (useFallback) {
        const priorCorrelation = lastImplementCorrelation.get(variant.kind);
        const priorCategory = priorCorrelation ? streamingRegistry.categoryOf(priorCorrelation) : undefined;
        // Terminal complete/empty prior = content-failure repair on fallback
        // model: fresh dispatch, no claim. Eligible terminal claims exactly
        // once; in-flight or already-claimed refuses pre-dispatch.
        if (fallbackUsedFor.has(variant.kind)) {
          throw taggedError("provider_error", "fallback refused: already claimed its one fallback attempt", { retryable: false });
        }
        fallbackUsedFor.add(variant.kind);
        const freshRepair = priorCorrelation !== undefined &&
          streamingRegistry.stateOf(priorCorrelation) === "terminal" &&
          (priorCategory === "complete" || priorCategory === "empty_implementation");
        if (priorCorrelation && !freshRepair) {
          try {
            streamingRegistry.claimFallback(priorCorrelation);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await options.onImplementCall?.({
              ...baseDiag, latencyMs: 0, contentChars: 0, category: "provider_error",
              outcome: "error", error: message.slice(0, 300),
              correlationId: priorCorrelation, fallbackEligible: false,
            });
            throw taggedError("provider_error", message, { retryable: false });
          }
        }
      }
      const startedAt = Date.now();
      // Production streaming carries its own connect/TTFT/idle deadlines;
      // an overall AbortSignal.timeout would kill healthy long reasoning.
      // The legacy overall deadline remains only for an injected transport.
      const callSignal = options.litellmTransport
        ? (() => {
            try { return AbortSignal.timeout(implementTimeoutMs); } catch { return undefined; }
          })()
        : undefined;
      let response: {
        content?: unknown;
        raw?: unknown;
        metadata?: unknown;
        decline?: { kind?: string; providerReason?: string };
        truncation?: unknown;
        usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number };
      };
      try {
        response = await activeProvider.generate({
          agent: implementSpec,
          messages: [
            { role: "system", content: implementSpec.instructions },
            { role: "user", content: prompt },
          ],
          tools: [],
          modalities: ["text"],
          maxOutputTokens: implementBudgets(route.maxOutputTokens).totalOutputTokens,
          reasoningEffort: "low",
          metadata: { variantKind: variant.kind, reasoningBudgetTokens: implementBudgets(route.maxOutputTokens).reasoningTokens, deliverableBudgetTokens: implementBudgets(route.maxOutputTokens).deliverableTokens },
          ...(callSignal ? { signal: callSignal } : {}),
        });
      } catch (error) {
        const latencyMs = Date.now() - startedAt;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof StreamingImplementError) {
          // Distinct streaming outcome: partial output survives as
          // diagnostics (chars/hash) plus the bounded excerpt the repair
          // flow already uses. Fallback eligibility is recorded, and the
          // correlation ID is what a later fallback dispatch claims against.
          const category = error.category as ImplementOutcomeCategory;
          lastImplementCorrelation.set(variant.kind, error.correlationId);
          await options.onImplementCall?.({
            ...baseDiag,
            latencyMs,
            contentChars: error.diagnostics.contentChars,
            reasoningChars: error.diagnostics.reasoningChars,
            contentSha256: error.diagnostics.contentSha256,
            ...(error.diagnostics.finishReason ? { finishReason: error.diagnostics.finishReason } : {}),
            ...(error.diagnostics.servedModel ? { servedModel: error.diagnostics.servedModel } : {}),
            ...(error.diagnostics.usage ? { usage: error.diagnostics.usage } : {}),
            category,
            outcome: "error",
            error: message.slice(0, 300),
            correlationId: error.correlationId,
            fallbackEligible: error.fallbackEligible,
          });
          const failure = taggedError(category, message, {
            retryable: error.fallbackEligible,
          }) as TaggedError;
          failure.correlationId = error.correlationId;
          failure.fallbackEligible = error.fallbackEligible;
          if (error.excerpt) failure.excerpt = error.excerpt;
          throw failure;
        }
        const brokerFatal = fatal(error) as TaggedError;
        const timeout = isTimeoutError(error);
        const category: ImplementOutcomeCategory = brokerFatal.fatal ? "broker_hard_stop" : timeout ? "timeout" : "provider_error";
        const failureMessage =
          category === "timeout"
            ? `implementation timeout: ${message}`
            : category === "broker_hard_stop"
              ? message
              : `implementation provider error: ${message}`;
        await options.onImplementCall?.({
          ...baseDiag,
          latencyMs,
          contentChars: 0,
          category,
          outcome: "error",
          error: message.slice(0, 300),
        });
        throw taggedError(category, failureMessage, {
          retryable: category === "provider_error",
          fatal: brokerFatal.fatal === true,
        });
      }
      const latencyMs = Date.now() - startedAt;
      const text = responseText(response.content);
      const finishReason = extractFinishReason(response);
      const servedModel = servedModelOf(response);
      const decline = response.decline;
      const refusal = decline
        ? `${decline.kind ?? "decline"}${decline.providerReason ? `:${decline.providerReason}` : ""}`
        : undefined;
      const streamMeta = (response.metadata ?? {}) as {
        correlationId?: unknown;
        reasoningChars?: unknown;
        contentSha256?: unknown;
        outcomeCategory?: unknown;
      };
      const correlationId = typeof streamMeta.correlationId === "string" ? streamMeta.correlationId : undefined;
      if (correlationId) lastImplementCorrelation.set(variant.kind, correlationId);
      const diagBase = {
        ...baseDiag,
        latencyMs,
        contentChars: text.length,
        ...(finishReason ? { finishReason } : {}),
        ...(servedModel ? { servedModel } : {}),
        ...(refusal ? { refusal } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(typeof streamMeta.reasoningChars === "number" ? { reasoningChars: streamMeta.reasoningChars } : {}),
        ...(typeof streamMeta.contentSha256 === "string" ? { contentSha256: streamMeta.contentSha256 } : {}),
        ...(response.usage ? { usage: response.usage } : {}),
      };
      const failWith = async (
        category: ImplementOutcomeCategory,
        message: string,
        failOptions: { retryable?: boolean; excerpt?: boolean; extra?: Partial<ImplementCallDiagnostic> } = {},
      ): Promise<never> => {
        await options.onImplementCall?.({
          ...diagBase,
          ...failOptions.extra,
          category,
          outcome: "error",
          error: message.slice(0, 300),
        });
        const failure = taggedError(category, message, { retryable: failOptions.retryable }) as TaggedError;
        if (correlationId) failure.correlationId = correlationId;
        if (failOptions.extra?.fallbackEligible !== undefined) {
          failure.fallbackEligible = failOptions.extra.fallbackEligible;
        }
        // Attach the offending model output so the single repair attempt can
        // show the model what it actually emitted instead of retrying blind.
        if (failOptions.excerpt && text.trim()) failure.excerpt = text;
        throw failure;
      };
      if (decline) {
        return failWith("refusal", `implementation refusal: provider declined (${refusal ?? "decline"}, chars=${text.length})`, {
          retryable: false,
          extra: { refusal },
        });
      }
      if (isTruncated(finishReason, response) && !text.trim()) {
        return failWith("EMPTY_IMPLEMENTATION",
          "EMPTY_IMPLEMENTATION: reasoning exhausted output cap, zero content (finish_reason=" + (finishReason ?? "length") + ")",
          { retryable: true, extra: { fallbackEligible: true } });
      }
      if (isTruncated(finishReason, response)) {
        // finish_reason=length is truncation, never success — even when the
        // partial text happens to parse. Usage was already committed by the
        // broker from the returned response; this earns the fallback attempt.
        return failWith(
          "truncated",
          `implementation truncated: finish_reason=${finishReason ?? "length"} (chars=${text.length})`,
          { retryable: true, excerpt: true, extra: { fallbackEligible: true } },
        );
      }
      const parsed = parseImplementOutput(text, {
        reasoningChars: typeof streamMeta.reasoningChars === "number" ? streamMeta.reasoningChars : undefined,
        reasoningTokens: response.usage?.reasoningTokens,
      });
      const evidence = implementEvidence({
        original: text, parsed,
        reasoningTokens: response.usage?.reasoningTokens,
        deliverableTokens: response.usage?.outputTokens,
      });
      if (parsed.category === "EMPTY_IMPLEMENTATION") {
        return failWith("EMPTY_IMPLEMENTATION",
          "EMPTY_IMPLEMENTATION: " + parsed.diagnostics.join("; "),
          { retryable: true, extra: { fallbackEligible: true } });
      }
      if (parsed.category === "DECLINED") {
        await options.onImplementCall?.({ ...diagBase, category: "refusal", outcome: "error", error: parsed.summary.slice(0,300) });
        return { patch: "", summary: parsed.summary };
      }
      if (parsed.category !== "VALID") {
        const category = parsed.category === "MALFORMED_DIFF" || parsed.category === "OUT_OF_SCOPE" ? "invalid_patch" : "invalid_schema";
        return failWith(category,
          "implementation " + parsed.category + ": " + parsed.diagnostics.join("; "),
          { retryable: true, excerpt: true });
      }
      await options.onImplementCall?.({
        ...diagBase, category: "success", outcome: "success", patchChars: parsed.patch.length,
      });
      return { patch: parsed.patch, summary: parsed.summary };
    },
  };
}
