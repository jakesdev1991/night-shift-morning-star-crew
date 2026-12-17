import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Stage files explicitly by name. Never `git add .`, never `git add -A`:
 * in a public repository, blanket staging is how secrets get published.
 */
export async function stageFiles(cwd: string, files: string[]): Promise<void> {
  if (files.length === 0) throw new Error("no files given to stage");
  for (const f of files) {
    if (f === "." || f === "-A" || f === "--all") {
      throw new Error(`refusing blanket staging: ${f}`);
    }
  }
  await execFileAsync("git", ["add", "--", ...files], { cwd });
}
