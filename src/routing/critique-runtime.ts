/**
 * Local critique runtime checks (PR3).
 *
 * Verifies a llama.cpp-compatible loopback server before a critique lane may
 * use it: endpoint reachability, served model identity, a real completion,
 * latency, token usage, loopback binding, model-file presence and SHA-256
 * integrity. Pure helpers + one orchestrator so the CLI stays thin and the
 * logic is unit-testable without a model.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { assertLoopbackBaseUrl } from "./model-routing.ts";

const exec = promisify(execFile);

export const HERETIC_MODEL_REPO = "DDevloper/Qwen3.5-0.8B-Unloop-heretic-GGUF";
export const HERETIC_MODEL_FILE = "Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf";
/** Route model pin; launch llama-server with `-a <pin>` so /v1/models reports it. */
export const HERETIC_MODEL_ALIAS = "qwen3.5-0.8b-unloop-heretic-q5_k_m";
export const HERETIC_MODEL_APPROX_BYTES = 565 * 1024 * 1024;

export interface ModelFileCheck {
  path: string | null;
  status: "verified" | "mismatch" | "missing" | "unverified";
  bytes: number | null;
  sha256: string | null;
  expectedSha256: string | null;
  reason?: string;
}

export interface ListeningCheck {
  port: number;
  addresses: string[];
  loopbackOnly: boolean;
  source: "ss" | "proc" | "unavailable";
}

export interface EndpointCheck {
  ok: boolean;
  baseUrl: string;
  reachable: boolean;
  modelListed: boolean;
  servedModels: string[];
  completionOk: boolean;
  latencyMs: number | null;
  usage: { promptTokens: number | null; completionTokens: number | null } | null;
  error?: string;
}

export interface CritiqueRuntimeReport {
  ok: boolean;
  checkedAt: string;
  baseUrl: string;
  modelPin: string;
  endpoint: EndpointCheck;
  listening: ListeningCheck;
  modelFile: ModelFileCheck;
  failures: string[];
}

export async function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function checkModelFile(input: { path?: string | null; expectedSha256?: string | null }): Promise<ModelFileCheck> {
  const path = input.path?.trim() || null;
  const expected = input.expectedSha256?.trim().toLowerCase() || null;
  if (expected !== null && !/^[a-f0-9]{64}$/.test(expected)) {
    return { path, status: "unverified", bytes: null, sha256: null, expectedSha256: expected, reason: "expected SHA-256 is not a 64-hex digest" };
  }
  if (!path) {
    return { path: null, status: "missing", bytes: null, sha256: null, expectedSha256: expected, reason: "model file path not provided (set LOCAL_MODEL_FILE)" };
  }
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) {
      return { path, status: "missing", bytes: null, sha256: null, expectedSha256: expected, reason: "not a non-empty regular file" };
    }
    const sha256 = await sha256File(path);
    if (!expected) {
      return { path, status: "unverified", bytes: info.size, sha256, expectedSha256: null, reason: "no expected SHA-256 supplied (set LOCAL_MODEL_SHA256); digest computed for comparison" };
    }
    if (sha256 !== expected) {
      return { path, status: "mismatch", bytes: info.size, sha256, expectedSha256: expected, reason: "computed SHA-256 does not match the expected digest" };
    }
    return { path, status: "verified", bytes: info.size, sha256, expectedSha256: expected };
  } catch (error) {
    return { path, status: "missing", bytes: null, sha256: null, expectedSha256: expected, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Parse `ss -ltnH` (or -ltn) output for listeners on `port`. */
export function parseSsListening(output: string, port: number): string[] {
  const addresses: string[] = [];
  for (const line of output.split("\n")) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 4) continue;
    // Local address is the 4th column in `ss -ltnH` (State Recv-Q Send-Q Local:Port Peer:Port ...).
    const local = tokens[3];
    const colon = local.lastIndexOf(":");
    if (colon < 1) continue;
    const localPort = Number(local.slice(colon + 1));
    if (localPort !== port) continue;
    let host = local.slice(0, colon);
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    addresses.push(host);
  }
  return addresses;
}

/** Parse /proc/net/tcp or /proc/net/tcp6 listeners for `port` (hex port, hex address). */
export function parseProcNetTcp(output: string, port: number, family: "ipv4" | "ipv6"): string[] {
  const addresses: string[] = [];
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  for (const line of output.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4 || fields[3] !== "0A") continue; // 0A = LISTEN
    const [hexAddr, hexLocalPort] = fields[1].split(":");
    if (hexLocalPort !== hexPort) continue;
    if (family === "ipv4" && hexAddr.length === 8) {
      const bytes = [0, 2, 4, 6].map((i) => parseInt(hexAddr.slice(i, i + 2), 16));
      addresses.push(bytes.reverse().join("."));
    } else if (family === "ipv6" && hexAddr.length === 32) {
      // Kernel prints 32-bit words in host order; loopback is ::1, wildcard is ::.
      const words = [0, 8, 16, 24].map((i) => hexAddr.slice(i, i + 8));
      const normalized = words.map((w) => parseInt(w, 16).toString(16).padStart(8, "0")).join("");
      if (normalized === "00000000000000000000000001000000") addresses.push("::1");
      else if (normalized === "0".repeat(32)) addresses.push("::");
      else addresses.push("::");
    }
  }
  return addresses;
}

export function isLoopbackOnly(addresses: string[]): boolean {
  if (addresses.length === 0) return false;
  const allowed = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  return addresses.every((a) => allowed.has(a));
}

export async function checkListening(port: number): Promise<ListeningCheck> {
  try {
    const { stdout } = await exec("ss", ["-ltnH"]);
    const addresses = parseSsListening(stdout, port);
    return { port, addresses, loopbackOnly: isLoopbackOnly(addresses), source: "ss" };
  } catch {
    // ss unavailable: fall back to /proc.
    try {
      const [v4, v6] = await Promise.all([
        (await import("node:fs/promises")).readFile("/proc/net/tcp", "utf8").catch(() => ""),
        (await import("node:fs/promises")).readFile("/proc/net/tcp6", "utf8").catch(() => ""),
      ]);
      if (!v4 && !v6) return { port, addresses: [], loopbackOnly: false, source: "unavailable" };
      const addresses = [...parseProcNetTcp(v4, port, "ipv4"), ...parseProcNetTcp(v6, port, "ipv6")];
      return { port, addresses, loopbackOnly: isLoopbackOnly(addresses), source: "proc" };
    } catch {
      return { port, addresses: [], loopbackOnly: false, source: "unavailable" };
    }
  }
}

export function parseModelIds(body: unknown): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  }
  return ids;
}

/** A served model id matches the pin by exact id or by normalized file/alias suffix. */
export function modelMatchesServed(pin: string, servedIds: string[]): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.gguf$/, "");
  const wanted = normalize(pin);
  const wantedFile = normalize(HERETIC_MODEL_FILE);
  const wantedFileNoQuant = wantedFile.replace(/-q5_k_m$/, "");
  return servedIds.some((id) => {
    const norm = normalize(id);
    return norm === wanted || norm === wantedFile || norm === wantedFileNoQuant || norm.includes(wanted);
  });
}

/** Probe GET /models and one tiny POST /chat/completions on a loopback endpoint. */
export async function checkLocalEndpoint(input: {
  baseUrl: string;
  modelPin: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<EndpointCheck> {
  let baseUrl: string;
  try {
    baseUrl = assertLoopbackBaseUrl(input.baseUrl);
  } catch (error) {
    return { ok: false, baseUrl: input.baseUrl, reachable: false, modelListed: false, servedModels: [], completionOk: false, latencyMs: null, usage: null, error: error instanceof Error ? error.message : String(error) };
  }
  const send = input.fetchImpl ?? fetch;
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 10_000, 500), 120_000);
  const withTimeout = async (path: string, init: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await send(`${baseUrl}${path}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  let servedModels: string[] = [];
  try {
    const modelsResponse = await withTimeout("/models", { method: "GET" });
    if (!modelsResponse.ok) throw new Error(`GET /models returned HTTP ${modelsResponse.status}`);
    servedModels = parseModelIds(await modelsResponse.json());
  } catch (error) {
    return { ok: false, baseUrl, reachable: false, modelListed: false, servedModels: [], completionOk: false, latencyMs: null, usage: null, error: error instanceof Error ? error.message : String(error) };
  }
  const modelListed = modelMatchesServed(input.modelPin, servedModels);
  if (!modelListed) {
    // Do not probe a model the server does not advertise: identity mismatch
    // is already a hard failure and a completion would only mask it.
    return {
      ok: false, baseUrl, reachable: true, modelListed: false, servedModels,
      completionOk: false, latencyMs: null, usage: null,
      error: `served model ids do not include the pin ${input.modelPin}`,
    };
  }
  const started = Date.now();
  try {
    const completion = await withTimeout("/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: input.modelPin,
        messages: [{ role: "user", content: "Reply with only the JSON object {\"ok\":true}" }],
        max_tokens: 32,
        temperature: 0,
        stream: false,
        response_format: { type: "json_object" },
      }),
    });
    const latencyMs = Date.now() - started;
    if (!completion.ok) throw new Error(`POST /chat/completions returned HTTP ${completion.status}`);
    const payload = await completion.json() as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("completion returned no message content");
    const usage = {
      promptTokens: typeof payload.usage?.prompt_tokens === "number" ? payload.usage.prompt_tokens : null,
      completionTokens: typeof payload.usage?.completion_tokens === "number" ? payload.usage.completion_tokens : null,
    };
    return { ok: modelListed && usage.promptTokens !== null && usage.completionTokens !== null, baseUrl, reachable: true, modelListed, servedModels, completionOk: true, latencyMs, usage, ...(modelListed ? {} : { error: `served model ids do not include the pin ${input.modelPin}` }) };
  } catch (error) {
    return { ok: false, baseUrl, reachable: true, modelListed, servedModels, completionOk: false, latencyMs: null, usage: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Short human-readable summary (plain text, no markdown). */
export function formatCritiqueRuntimeReport(report: CritiqueRuntimeReport): string {
  const lines: string[] = [];
  lines.push(`critique runtime check: ${report.ok ? "OK" : "FAILED"}`);
  lines.push(`  baseUrl: ${report.baseUrl}`);
  lines.push(`  modelPin: ${report.modelPin}`);
  lines.push(`  endpoint: reachable=${report.endpoint.reachable} modelListed=${report.endpoint.modelListed} completion=${report.endpoint.completionOk} latencyMs=${report.endpoint.latencyMs ?? "n/a"} tokens=${report.endpoint.usage ? `${report.endpoint.usage.promptTokens ?? "?"}/${report.endpoint.usage.completionTokens ?? "?"}` : "n/a"}`);
  lines.push(`  listening: source=${report.listening.source} port=${report.listening.port} addresses=[${report.listening.addresses.join(", ")}] loopbackOnly=${report.listening.loopbackOnly}`);
  lines.push(`  modelFile: status=${report.modelFile.status} bytes=${report.modelFile.bytes ?? "n/a"} sha256=${report.modelFile.sha256 ?? "n/a"}`);
  for (const failure of report.failures) lines.push(`  failure: ${failure}`);
  return lines.join("\n");
}

/** Full runtime check: endpoint, loopback binding, and (if given) model file integrity. */
export async function runCritiqueRuntimeCheck(input: {
  baseUrl: string;
  modelPin: string;
  modelFile?: string | null;
  expectedSha256?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  listening?: ListeningCheck;
}): Promise<CritiqueRuntimeReport> {
  const failures: string[] = [];
  const endpoint = await checkLocalEndpoint({ baseUrl: input.baseUrl, modelPin: input.modelPin, timeoutMs: input.timeoutMs, fetchImpl: input.fetchImpl });
  if (!endpoint.reachable) failures.push(`endpoint unreachable: ${endpoint.error ?? "unknown error"}`);
  else if (!endpoint.modelListed) failures.push(`served model identity mismatch: pin ${input.modelPin}; served [${endpoint.servedModels.join(", ")}]`);
  if (!endpoint.completionOk) failures.push(`completion check failed: ${endpoint.error ?? "no response"}`);
  if (endpoint.ok && endpoint.usage && (endpoint.usage.promptTokens === null || endpoint.usage.completionTokens === null)) {
    failures.push("completion did not report token usage");
  }

  let listening: ListeningCheck;
  if (input.listening) {
    listening = input.listening;
  } else {
    let port: number | null = null;
    try {
      const url = new URL(endpoint.baseUrl);
      port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    } catch {
      port = null;
    }
    listening = port === null ? { port: 0, addresses: [], loopbackOnly: false, source: "unavailable" } : await checkListening(port);
  }
  if (listening.source === "unavailable") failures.push("could not determine listener binding (ss and /proc unavailable)");
  else if (!listening.loopbackOnly) failures.push(`endpoint is not loopback-only: [${listening.addresses.join(", ")}]`);

  const modelFile = await checkModelFile({ path: input.modelFile, expectedSha256: input.expectedSha256 });
  if (modelFile.status === "missing") failures.push(`model file: ${modelFile.reason ?? "missing"}`);
  else if (modelFile.status === "mismatch") failures.push("model file SHA-256 does not match the expected digest");
  else if (modelFile.status === "unverified") failures.push(`model file integrity unverified: ${modelFile.reason ?? "no expected digest"}`);

  return {
    ok: failures.length === 0,
    checkedAt: new Date().toISOString(),
    baseUrl: endpoint.baseUrl,
    modelPin: input.modelPin,
    endpoint,
    listening,
    modelFile,
    failures,
  };
}
