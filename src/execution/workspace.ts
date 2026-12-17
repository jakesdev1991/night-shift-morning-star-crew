import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Capture the working-tree diff an agent produced, for verification. */
export async function captureDiff(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["diff"], { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}
