// Child-process writer fixture for cross-process RunLog lock tests.
// Usage: node run-log-writer.mjs <logPath> <runId> <worker> <count>
import { RunLog } from "../../src/evidence/run-log.ts";

const [logPath, runId, worker, countArg] = process.argv.slice(2);
const count = Number(countArg);
if (!logPath || !runId || !worker || !Number.isInteger(count) || count < 1) {
  console.error("usage: run-log-writer.mjs <logPath> <runId> <worker> <count>");
  process.exit(2);
}
const log = new RunLog(logPath, runId);
for (let i = 0; i < count; i += 1) {
  const event = await log.append("concurrent.event", { worker, i });
  if (event.seq < 1) {
    console.error(`invalid seq ${event.seq}`);
    process.exit(3);
  }
}
console.log(JSON.stringify({ worker, count }));
