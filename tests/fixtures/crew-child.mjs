// Simulated crew process for the pull-the-plug integration test.
// Plain JS on purpose: it is spawned as a standalone child process and must
// not import TypeScript sources. The checkpoint write below mirrors the shape
// and atomicity of src/persistence/checkpoints.ts (tmp file + rename).
//
// Usage: node crew-child.mjs <checkpointDir> <workLog>

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const TOTAL_STEPS = 6;
const STEP_DELAY_MS = 150;

const [checkpointDir, workLog] = process.argv.slice(2);
if (!checkpointDir || !workLog) {
  console.error("usage: crew-child.mjs <checkpointDir> <workLog>");
  process.exit(2);
}

const checkpointPath = join(checkpointDir, "checkpoint.json");
const stepName = (n) => `step-${n}`;
const stepNumber = (name) => {
  const match = /^step-([1-9]\d*)$/.exec(name);
  return match ? Number(match[1]) : 0;
};

function writeCheckpoint(step, completedSteps) {
  const checkpoint = {
    step,
    state: { completedSteps },
    savedAt: new Date().toISOString(),
  };
  const payload = JSON.stringify(checkpoint, null, 2);
  mkdirSync(dirname(checkpointPath), { recursive: true });
  const tmp = `${checkpointPath}.tmp`;
  writeFileSync(tmp, payload, "utf8");
  renameSync(tmp, checkpointPath);
}

function readCompletedSteps() {
  const completed = new Set();
  // A checkpoint is normally the source of truth for completed steps.
  try {
    const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8"));
    const steps = checkpoint?.state?.completedSteps;
    if (Array.isArray(steps)) {
      for (const step of steps) if (stepNumber(step) > 0) completed.add(step);
    }
    if (stepNumber(checkpoint?.step) > 0) completed.add(checkpoint.step);
  } catch {
    // No checkpoint yet, or a torn tmp file left behind by a killed write:
    // ignore it and fall through to the work log.
  }
  // The work log is the durable record of completed steps. A SIGKILL between
  // the append and the checkpoint rename leaves a step logged but not yet
  // checkpointed; treating it as completed keeps steps from running twice.
  try {
    for (const line of readFileSync(workLog, "utf8").split("\n")) {
      const step = line.trim();
      if (stepNumber(step) > 0) completed.add(step);
    }
  } catch {
    // First run: no work log yet.
  }
  return [...completed].sort((a, b) => stepNumber(a) - stepNumber(b));
}

// Abrupt death: do not finish the step in flight, do not flush anything.
process.on("SIGTERM", () => process.exit(143));

const completedSteps = readCompletedSteps();
const lastCompleted = completedSteps.length > 0 ? stepNumber(completedSteps.at(-1)) : 0;

if (lastCompleted > 0) {
  console.log(`RESUMED from ${stepName(lastCompleted)}`);
}
console.log("READY");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(dirname(workLog), { recursive: true });
for (let n = lastCompleted + 1; n <= TOTAL_STEPS; n++) {
  await sleep(STEP_DELAY_MS);
  const step = stepName(n);
  appendFileSync(workLog, `${step}\n`, "utf8");
  completedSteps.push(step);
  writeCheckpoint(step, completedSteps);
}

process.exit(0);
