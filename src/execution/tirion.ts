import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface TirionResult {
  stdout: string;
  stderr: string;
}

/**
 * Tirion runs as a real CLI subprocess. The crew hands it a bounded repair
 * prompt; its diff is captured by the workspace layer and verified before
 * anything merges. Supervised until the safety broker is proven.
 */
export async function runTirion(prompt: string, cwd: string): Promise<TirionResult> {
  const { stdout, stderr } = await execFileAsync("tirion", ["--prompt", prompt], {
    cwd,
    timeout: 30 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}
