import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runTests(cwd: string): Promise<boolean> {
  try {
    await execFileAsync("npm", ["test"], { cwd, timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
    return true;
  } catch {
    return false;
  }
}
