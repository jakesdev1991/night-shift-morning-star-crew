import { agent, createOmega, type ModelProvider } from "@future-agi/omega-core";
import type { SafetyBroker } from "../safety/broker.ts";
import { brokeredProvider } from "../crew/brokered-provider.ts";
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

function parseProposal(raw: unknown): Omit<OmegaProposal, "id" | "role"> {
  const o = raw as Record<string, unknown>;
  const changes = Array.isArray(o?.changes) ? o.changes : null;
  if (!changes) throw new Error("proposal.changes must be an array");
  const parsedChanges = changes.map((c, i) => {
    const cc = c as Record<string, unknown>;
    return { path: asString(cc?.path, `changes[${i}].path`), description: asString(cc?.description, `changes[${i}].description`) };
  });
  if (parsedChanges.length === 0) throw new Error("proposal.changes must not be empty");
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
export function createBrokeredEvolution(options: {
  broker: SafetyBroker;
  provider: ModelProvider;
  cwd: string;
  /** Test seam: replaces the Omega round-trip. Production leaves this unset. */
  runAgent?: (role: string, input: string) => Promise<string>;
}): BrokeredEvolution {
  const { broker, provider, cwd } = options;
  const ids = Object.fromEntries(OMEGA_ROLES.map((r) => [r, `omega-${r}`])) as Record<OmegaRole, string>;

  const runAgent = options.runAgent ?? (() => {
    const agents = OMEGA_ROLES.map((role) =>
      agent({
        id: ids[role],
        name: ids[role],
        instructions: `${OMEGA_ROLE_BRIEFS[role]} Respond with ONLY a JSON object, no prose.`,
        model: provider.id,
        tools: [],
        handoffs: [],
        description: OMEGA_ROLE_BRIEFS[role].slice(0, 200),
      }),
    );
    const brokered = brokeredProvider(provider, broker, "evolution");
    const app = createOmega({ agents, providers: [brokered], defaultAgent: ids.architect });
    return async (role: string, input: string): Promise<string> => {
      const output = await app.run(role, input, { maxHandoffs: 0 });
      const content = output.content;
      return typeof content === "string"
        ? content
        : content.filter((p) => p.type === "text").map((p) => p.text).join("");
    };
  })();

  const call = async (role: OmegaRole, prompt: string): Promise<unknown> => {
    const text = await runAgent(ids[role], prompt);
    return EXTRACTORS.object(text);
  };

  return {
    propose: async (role, context) =>
      parseProposal(await call(role, `MISSION CONTEXT:\n${context}\n\nPropose your solution as JSON: {"summary":string,"changes":[{"path":string,"description":string}],"risks":string[],"evidenceRefs":string[]}`)),
    critique: async (critic, proposal, context) =>
      parseCritique(await call(critic, `${PEER_REVIEW_BRIEF}\n\nCONTEXT:\n${context}\n\nPROPOSAL (${proposal.role}):\n${JSON.stringify(proposal)}\n\nRespond as JSON: {"weaknesses":string[],"missingConsiderations":string[],"citations":string[],"verdict":"support"|"challenge"|"reject"}`)),
    synthesize: async (proposals, critiques, context) =>
      parseSynthesis(
        await call("architect", `${SYNTHESIS_BRIEF}\n\nCONTEXT:\n${context}\n\nPROPOSALS:\n${JSON.stringify(proposals)}\n\nCRITIQUES:\n${JSON.stringify(critiques)}\n\nRespond as JSON: {"variants":[{"kind":"standalone"|"synthesized"|"minimal-risk"|"high-impact","description":string,"parentProposalIds":string[],"retained":string[],"discarded":string[],"combined":string[],"rationale":string}]}`),
        proposals,
      ),
  };
}
