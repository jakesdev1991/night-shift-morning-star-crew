/**
 * Operator command handlers.
 *
 * Pure enough to call from tests: every command returns stdout and an exit
 * code instead of calling process.exit directly. The CLI entrypoint only
 * prints the result and sets process.exitCode.
 */
import { Workspace } from "./workspace.ts";
import { defaultConfig, type NightShiftConfig } from "./config.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { operatorStatus } from "./status.ts";
import { contextForGoal, facts, impactOf, ingestRunLog, recordFact, searchSymbols, traceDependencies } from "./brain.ts";
import { morningReportFromRunLog } from "../reporting/run-report.ts";
import type { KnowledgeKind } from "../forge/knowledge.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
}

function j(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const VALUE_FLAGS = new Set([
  "--name", "--goal", "--proposer", "--certifier", "--max-usd", "--max-tokens",
  "--max-chars", "--kind", "--subject", "--source", "--confidence", "--evidence",
  "--commit", "--out", "--max-cycles", "--limit", "--bwrap-path",
]);

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

export async function executeOperatorCommand(
  command: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  root: string = process.cwd(),
): Promise<CommandResult> {
  const workspace = Workspace.open(root, env);
  const asJson = hasFlag(args, "--json");
  const positional = positionalArgs(args);
  const ok = (stdout: string): CommandResult => ({ exitCode: 0, stdout });
  const fail = (message: string): CommandResult => ({ exitCode: 1, stdout: `${message}\n` });

  try {
    switch (command) {
      case "init": {
        const configOverrides: Partial<NightShiftConfig> = {};
        const name = flag(args, "--name");
        const goal = flag(args, "--goal");
        const proposer = flag(args, "--proposer");
        const certifier = flag(args, "--certifier");
        const maxUsd = flag(args, "--max-usd");
        const maxTokens = flag(args, "--max-tokens");
        if (name || goal) configOverrides.project = { ...defaultConfig(root).project, ...(name ? { name } : {}), ...(goal ? { goal } : {}) };
        if (proposer || certifier) {
          configOverrides.mission = {
            ...defaultConfig(root).mission,
            ...(proposer ? { proposer } : {}),
            ...(certifier ? { certifier } : {}),
          };
        }
        if (maxUsd || maxTokens) {
          configOverrides.safety = {
            ...defaultConfig(root).safety,
            ...(maxUsd ? { maxUsd: Number(maxUsd) } : {}),
            ...(maxTokens ? { maxTokens: Number(maxTokens) } : {}),
          };
        }
        const result = workspace.init({ force: hasFlag(args, "--force"), config: configOverrides });
        if (asJson) return ok(j(result));
        return ok(`Night Shift workspace ready at ${result.paths.dir}\n  config: ${result.paths.config}\n  gitignore updated: ${result.gitignoreUpdated}\n  budget: ${result.config.safety.maxTokens} tokens / $${result.config.safety.maxUsd}, ${result.config.safety.maxRpm} RPM\n`);
      }

      case "doctor": {
        const report = await runDoctor(workspace);
        const out = asJson ? `${j(report)}` : `${formatDoctorReport(report)}\n`;
        return { exitCode: report.ok ? 0 : 1, stdout: out };
      }

      case "status":
      case "overview": {
        const status = await operatorStatus(workspace);
        if (asJson) return ok(j(status));
        const lines = [
          `Night Shift · ${status.project.name} (${status.project.branch ?? "detached"} @ ${(status.project.head ?? "none").slice(0, 12)})`,
          `  offline readiness: ${status.doctor.ok ? "READY" : "BLOCKED"} | live dispatch: ${status.doctor.readyForLive ? "READY" : "NOT READY"}`,
          `  broker: ${status.broker.committedTokens}/${status.limits.maxTokens} tokens, $${status.broker.committedUsd.toFixed(4)}/$${status.limits.maxUsd}, ${status.broker.openReservations} open, kill=${status.safety.killSwitchEngaged ? "ENGAGED" : "clear"}`,
          `  brain: ${status.brain.index ? `${status.brain.index.files} files / ${status.brain.index.symbols} symbols (gen ${status.brain.index.generation}, ${status.brain.index.commit.slice(0, 12)})` : "index empty"} | ${status.brain.stats.current} facts`,
          `  missions: ${status.missions.length} (${status.missions.map((m) => `${m.record.id}:${m.record.state}`).join(", ") || "none"})`,
          `  evidence: ${status.runLog.valid ? "VALID" : `INVALID (${status.runLog.errors.join("; ")})`}, ${status.runLog.events} events`,
          `  sandbox: ${status.safety.sandbox} | router: ${status.safety.routerReady ? "ready" : `${status.safety.routerIssues.length} issue(s)`}`,
        ];
        return ok(`${lines.join("\n")}\n`);
      }

      case "index": {
        const forge = workspace.forge();
        try {
          const result = await forge.index({ force: hasFlag(args, "--force") });
          if (asJson) return ok(j(result));
          return ok([
            `indexed generation ${result.generation} @ ${result.commit.slice(0, 12)}`,
            `  ${result.files} files · ${result.symbols} symbols · ${result.chunks} chunks`,
            `  changed ${result.changed.length} · removed ${result.removed.length} · unchanged ${result.unchanged}`,
          ].join("\n") + "\n");
        } finally {
          forge.close();
        }
      }

      case "context": {
        const goal = positional.join(" ");
        if (!goal.trim()) return fail("usage: nightshift context <goal>");
        const pkg = await contextForGoal(workspace, goal, Number(flag(args, "--max-chars") ?? 16_000));
        if (asJson) return ok(j(pkg));
        return ok(`# Context for: ${pkg.task}\n# generation=${pkg.generation ?? "none"} commit=${pkg.commit ?? "none"} slices=${pkg.slices.length} unknowns=${pkg.unknowns.length}\n\n${pkg.text}\n`);
      }

      case "symbols": {
        const query = positional.join(" ");
        return ok(j(await searchSymbols(workspace, query, Number(flag(args, "--limit") ?? 20))));
      }

      case "impact": {
        if (!positional.length) return fail("usage: nightshift impact <file...>");
        return ok(j(await impactOf(workspace, positional)));
      }

      case "deps": {
        if (!positional.length) return fail("usage: nightshift deps <file-or-symbol>");
        return ok(j(await traceDependencies(workspace, positional[0])));
      }

      case "facts": {
        const kind = flag(args, "--kind") as KnowledgeKind | undefined;
        const subject = flag(args, "--subject");
        const all = hasFlag(args, "--all");
        return ok(j(facts(workspace, { kind, subject, includeSuperseded: all, limit: 200 })));
      }

      case "facts:add": {
        const [kind, subject, ...rest] = positional;
        const statement = rest.join(" ");
        if (!kind || !subject || !statement) {
          return fail("usage: nightshift facts:add <kind> <subject> <statement> [--source S] [--confidence N]");
        }
        const fact = recordFact(workspace, {
          kind: kind as KnowledgeKind,
          subject,
          statement,
          source: flag(args, "--source") ?? "operator",
          confidence: Number(flag(args, "--confidence") ?? 0.8),
          evidence: flag(args, "--evidence") ?? null,
          commit: flag(args, "--commit") ?? null,
        });
        return ok(j(fact));
      }

      case "facts:ingest": {
        return ok(j(await ingestRunLog(workspace)));
      }

      case "mission:create": {
        const [id, ...rest] = positional;
        if (!id || !rest.length) return fail("usage: nightshift mission:create <id> <goal> [--max-cycles N]");
        const director = workspace.director();
        try {
          const mission = director.createMission({
            id,
            goal: rest.join(" "),
            maxCycles: Number(flag(args, "--max-cycles") ?? workspace.config().mission.maxCycles),
          });
          return ok(j(mission));
        } finally {
          director.close();
        }
      }

      case "mission:list": {
        const director = workspace.director();
        try {
          return ok(j(director.missions()));
        } finally {
          director.close();
        }
      }

      case "mission:show": {
        const id = positional[0];
        if (!id) return fail("usage: nightshift mission:show <id>");
        const director = workspace.director();
        try {
          const record = director.mission(id);
          if (!record) return fail(`unknown mission: ${id}`);
          return ok(j({
            record,
            targets: director.targets(id),
            cycles: director.cycles(id),
            decisions: director.decisions(id),
            promotions: director.promotions(id),
            forgeRefreshes: director.forgeRefreshes(id),
          }));
        } finally {
          director.close();
        }
      }

      case "mission:start":
      case "mission:interrupt":
      case "mission:resume":
      case "mission:stop":
      case "mission:fail": {
        const id = positional[0];
        if (!id) return fail(`usage: nightshift ${command} <id>`);
        const action = command.slice("mission:".length) as "start" | "interrupt" | "resume" | "stop" | "fail";
        const director = workspace.director();
        try {
          return ok(j(director[action](id)));
        } finally {
          director.close();
        }
      }

      case "report": {
        const status = await operatorStatus(workspace, { includeDoctor: false, recentEvents: 0 });
        const report = await morningReportFromRunLog(workspace.paths.runLog, {
          budgetTokensUsed: status.broker.committedTokens,
          budgetUsdUsed: status.broker.committedUsd,
        });
        const out = flag(args, "--out");
        if (out) {
          const saved = workspace.saveReport(out, report);
          return ok(`Report written to ${saved}\n`);
        }
        return ok(report);
      }

      default:
        return fail(`unknown operator command: ${command}`);
    }
  } catch (error) {
    return fail(`nightshift ${command}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
