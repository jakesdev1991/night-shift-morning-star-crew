#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npm test
npm run build

node --input-type=module -e '
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointStore } from "./dist/src/persistence/checkpoints.js";

const dir = await mkdtemp(join(tmpdir(), "pull-the-plug-"));
const path = join(dir, "checkpoint.json");
const store = new CheckpointStore(path);
await store.saveWithManifest("triage", { completedSteps: ["triage"] });
await store.saveWithManifest("investigate", { completedSteps: ["triage", "investigate"] });
const verification = await store.verifyManifest();
console.log(JSON.stringify({ checkpoint: path, verification }, null, 2));
if (!verification.ok) process.exit(1);
'
