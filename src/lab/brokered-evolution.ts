import { agent, createOmega, type ModelProvider } from "@future-agi/omega-core";
import type { SafetyBroker } from "../safety/broker.ts";
import { brokeredProvider, NIM_MODEL_PRICING, type ModelPricing } from "../crew/brokered-provider.ts";
import { DEFAULT_ROUTES, assertDirectRoutesMatch, type RouteSet, type RouteStage } from "../routing/model-routing.ts";
import { createLiteLLMProvider } from "../routing/litellm.ts";
import { OMEGA_ROLE_BRIEFS, PEER_REVIEW_BRIEF, SYNTHESIS_BRIEF } from "./evolution-roles.ts";
import type { OmegaRole, OmegaProposal, PeerCritique, SynthesisOutput } from "./evolution-rounds.ts";
import { OMEGA_ROLES } from "./evolution-rounds.ts";

export interface BrokeredEvolution {
  propose: (role: OmegaRole, context: string) => Promise<Omit<OmegaProposal, "id" | "role">>;
  critique: (critic: OmegaRole, proposal: OmegaProposal, context: string) => Promise<Omit<PeerCritique, "proposalId" | "criticRole">>;
  synthesize: (proposals: OmegaProposal[], critiques: PeerCritique[], context: string) => Promise<SynthesisOutput>;
}

const EXTRACTORS = {
  object: (text: string): unknown => {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("no JSON object in model output");
    return JSON.parse(match[0]);
  },
};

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

function parseProposal(raw: unknown): Omit<OmegaProposal, "id" | "role"> {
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
  return {
    summary: asString(o.summary, "summary"),
    changes: parsedChanges,
    risks: asStringArray(o.risks ?? [], "risks"),
    evidenceRefs: asStringArray(o.evidenceRefs ?? [], "evidenceRefs"),
  };
}

function parseCritique(raw: unknown): Omit<PeerCritique, "proposalId" | "criticRole"> {
  const o = raw as Record<string, unknown>;
  const verdict = o?.verdict;
  if (verdict !== "support" && verdict !== "challenge" && verdict !== "reject") {
    throw new Error("critique.verdict must be support|challenge|reject");
  }
  return {
    weaknesses: asStringArray(o.weaknesses ?? [], "weaknesses"),
    missingConsiderations: asStringArray(o.missingConsiderations ?? [], "missingConsiderations"),
    citations: asStringArray(o.citations ?? [], "citations"),
    verdict,
  };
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
  stage: RouteStage;
  backend: "direct" | "litellm";
  model: string;
  account: string;
  maxOutputTokens: number;
}

export interface RouteDispatch {
  seq: number;
  stage: RouteStage;
  backend: RouteDecision["backend"];
  model: string;
  account: string;
  maxOutputTokens: number;
  at: string;
  outcome: "attempt" | "success" | "error";
  error?: string;
}

export function createBrokeredEvolution(options: {
  broker: SafetyBroker;
  provider: ModelProvider;
  cwd: string;
  /** Test seam: replaces the Omega round-trip. Production leaves this unset. */
  runAgent?: (role: string, input: string) => Promise<string>;
  /** Stage routing table. Defaults to DEFAULT_ROUTES (direct NIM for all stages). */
  routes?: RouteSet;
  /** Required when any route uses the litellm backend. */
  litellmBaseUrl?: string;
  /**
   * The model the direct provider is actually configured with. Required
   * whenever any route uses the direct backend; verified against the route
   * table at construction so route decisions always name the real model.
   * Defaults to OMEGA_MODEL from the environment.
   */
  directModel?: string;
  /** Called once per stage at construction with the resolved routing decision. */
  onRouteDecision?: (decision: RouteDecision) => void;
  /**
   * Called (and awaited) around every provider dispatch, with the selected
   * route and the dispatch outcome. Failure to record aborts the dispatch —
   * an unrecorded call must never reach a provider.
   */
  onDispatch?: (dispatch: RouteDispatch) => void | Promise<void>;
}): BrokeredEvolution {
  const { broker, provider, cwd } = options;
  const routes = options.routes ?? DEFAULT_ROUTES;
  const directModel = options.directModel ?? process.env.OMEGA_MODEL;
  if (Object.values(routes).some((r) => r.backend === "direct")) {
    if (!directModel) {
      throw new Error("direct route(s) configured but no direct model is known: pass directModel or set OMEGA_MODEL");
    }
    assertDirectRoutesMatch(routes, directModel);
  }
  const ids = Object.fromEntries(OMEGA_ROLES.map((r) => [r, `omega-${r}`])) as Record<OmegaRole, string>;
  // Per-stage providers from the routing table; every route still goes
  // through the broker. LiteLLM is a routing/adapter layer, never a spend
  // authority.
  const pricingFor = (stage: RouteStage): ModelPricing => {
    const route = routes[stage];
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
  let dispatchSeq = 0;
  const instrument = (stage: RouteStage, raw: ModelProvider): ModelProvider => {
    if (!options.onDispatch) return raw;
    const route = routes[stage];
    const next = () => ++dispatchSeq;
    return {
      ...raw,
      supports: raw.supports,
      async generate(request: Parameters<ModelProvider["generate"]>[0]): ReturnType<ModelProvider["generate"]> {
        const seq = next();
        const base = { seq, stage, backend: route.backend, model: route.model, account: route.account, maxOutputTokens: route.maxOutputTokens, at: new Date().toISOString() };
        await options.onDispatch!({ ...base, outcome: "attempt" });
        try {
          const response = await raw.generate(request);
          await options.onDispatch!({ ...base, outcome: "success" });
          return response;
        } catch (error) {
          await options.onDispatch!({ ...base, outcome: "error", error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    };
  };
  const stageProvider = (stage: RouteStage): ModelProvider => {
    const route = routes[stage];
    // Fail before constructing anything if we cannot price this route.
    const pricing = pricingFor(stage);
    let raw: ModelProvider;
    if (route.backend === "litellm") {
      raw = createLiteLLMProvider({ baseUrl: options.litellmBaseUrl ?? process.env.LITELLM_BASE_URL ?? "http://127.0.0.1:4000", route });
    } else {
      raw = provider;
    }
    options.onRouteDecision?.({ stage, backend: route.backend, model: route.model, account: route.account, maxOutputTokens: route.maxOutputTokens });
    return brokeredProvider(instrument(stage, raw), broker, `evolution-${stage}`, { maxOutputTokens: route.maxOutputTokens, pricing });
  };
  const proposalProvider = stageProvider("proposal");
  const critiqueProvider = stageProvider("critique");
  const synthProvider = stageProvider("synthesis");

  const runAgent = options.runAgent ?? (() => {
    const mk = (stage: "proposal" | "critique" | "synthesis", id: string, instructions: string) =>
      agent({
        id: `${stage}-${id}`,
        name: `${stage}-${id}`,
        instructions,
        model: { proposal: proposalProvider, critique: critiqueProvider, synthesis: synthProvider }[stage].id,
        tools: [],
        handoffs: [],
        description: instructions.slice(0, 200),
      });
    const proposalAgents = OMEGA_ROLES.map((role) =>
      mk("proposal", ids[role], `${OMEGA_ROLE_BRIEFS[role]} Respond with ONLY a JSON object, no prose.`),
    );
    const critiqueAgents = OMEGA_ROLES.map((role) =>
      mk("critique", ids[role], `${PEER_REVIEW_BRIEF} Respond with ONLY a JSON object, no prose.`),
    );
    const synthAgents = [mk("synthesis", "synth", `${SYNTHESIS_BRIEF} Respond with ONLY a JSON object, no prose.`)];
    const apps = {
      proposal: createOmega({ agents: proposalAgents, providers: [proposalProvider], defaultAgent: `proposal-${ids.architect}` }),
      critique: createOmega({ agents: critiqueAgents, providers: [critiqueProvider], defaultAgent: `critique-${ids.architect}` }),
      synthesis: createOmega({ agents: synthAgents, providers: [synthProvider], defaultAgent: "synthesis-synth" }),
    };
    return async (role: string, input: string): Promise<string> => {
      const [stage, rest] = role.split(":", 2);
      const agentId = stage === "synthesis" ? "synthesis-synth" : `${stage}-${rest}`;
      const app = apps[stage as keyof typeof apps];
      if (!app) throw new Error(`unknown evolution stage: ${stage}`);
      const output = await app.run(agentId, input, { maxHandoffs: 0 });
      const content = output.content;
      return typeof content === "string"
        ? content
        : content.filter((p) => p.type === "text").map((p) => p.text).join("");
    };
  })();

  const call = async (stage: "proposal" | "critique" | "synthesis", prompt: string, roleKey?: OmegaRole): Promise<unknown> => {
    const key = stage === "synthesis" ? "synthesis" : `${stage}:${ids[roleKey ?? "architect"]}`;
    let text: string;
    try {
      text = await runAgent(key, prompt);
    } catch (error) {
      throw fatal(error);
    }
    try {
      return EXTRACTORS.object(text);
    } catch (error) {
      throw fatal(error);
    }
  };

  return {
    propose: async (role, context) => {
      const prompt = `MISSION CONTEXT:\n${context}\n\nPropose your solution as JSON. If you can name a concrete change, return {"summary":string,"changes":[{"path":string,"description":string}],"risks":string[],"evidenceRefs":string[]} with a NON-EMPTY changes array. If genuinely nothing is worth changing, return {"decline":true,"reason":string} — do not invent changes.`;
      try {
        return parseProposal(await call("proposal", prompt, role));
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal) throw error;
        const repair = `Your previous response was invalid: ${(error as Error).message}\n\nReply with ONLY the corrected JSON object for the same task. Either a complete proposal with a non-empty changes array, or {"decline":true,"reason":string}. No prose.`;
        return parseProposal(await call("proposal", repair, role));
      }
    },
    critique: async (critic, proposal, context) =>
      parseCritique(await call("critique", `${PEER_REVIEW_BRIEF}\n\nCONTEXT:\n${context}\n\nPROPOSAL (${proposal.role}):\n${JSON.stringify(proposal)}\n\nRespond as JSON: {"weaknesses":string[],"missingConsiderations":string[],"citations":string[],"verdict":"support"|"challenge"|"reject"}`, critic)),
    synthesize: async (proposals, critiques, context) =>
      parseSynthesis(
        await call("synthesis", `${SYNTHESIS_BRIEF}\n\nCONTEXT:\n${context}\n\nPROPOSALS:\n${JSON.stringify(proposals)}\n\nCRITIQUES:\n${JSON.stringify(critiques)}\n\nRespond as JSON: {"variants":[{"kind":"standalone"|"synthesized"|"minimal-risk"|"high-impact","description":string,"parentProposalIds":string[],"retained":string[],"discarded":string[],"combined":string[],"rationale":string}]}`),
        proposals,
      ),
  };
}
