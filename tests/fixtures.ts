import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Real temporary repository snapshot. Citations in tests must resolve
 * against actual files so production citation verification stays strict.
 */
export async function repoFixture(files: Record<string, string> = { "src/b.ts": "export const b = 1;\n" }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-repo-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

/** All four synthesis variants required by the evolution engine, parented by the first proposal. */
export function fourVariants(proposals: Array<{ id: string }>) {
  const parent = proposals[0].id;
  return [
    { kind: "standalone" as const, description: "standalone", parentProposalIds: [parent], retained: [], discarded: [], combined: [], rationale: "cleanest single design" },
    { kind: "synthesized" as const, description: "combo", parentProposalIds: [parent], retained: [], discarded: [], combined: [], rationale: "combines strengths" },
    { kind: "minimal-risk" as const, description: "small", parentProposalIds: [parent], retained: [], discarded: [], combined: [], rationale: "least blast radius" },
    { kind: "high-impact" as const, description: "large", parentProposalIds: [parent], retained: [], discarded: [], combined: [], rationale: "largest upside" },
  ];
}
