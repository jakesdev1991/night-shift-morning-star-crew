import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface TestRunResult {
  passed: boolean;
  exitCode: number | null;
  summary: string;
}

/** Run the suite and retain bounded diagnostics instead of hiding failures. */
export async function runTestsDetailed(cwd: string): Promise<TestRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync("npm", ["test"], {
      cwd,
      timeout: 15 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { passed: true, exitCode: 0, summary: (stdout || stderr).slice(-4000) };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    const summary = [failure.killed ? "test command timed out" : "test command failed", failure.stdout, failure.stderr]
      .filter(Boolean)
      .join("\n")
      .slice(-4000);
    return {
      passed: false,
      exitCode: typeof failure.code === "number" ? failure.code : null,
      summary,
    };
  }
}

export async function runTests(cwd: string): Promise<boolean> {
  return (await runTestsDetailed(cwd)).passed;
}
