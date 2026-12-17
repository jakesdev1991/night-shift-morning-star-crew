# Portable evidence capsules

Night Shift can package a small, inspectable record of a run for offline review.
A capsule contains a mission, explicit acceptance criteria, an honest verdict
(`verified`, `partial`, `blocked`, or `failed`), ordered event records, and
artifacts with byte counts and SHA-256 digests. The format is versioned and
provider-neutral; use it for CI jobs, local builds, research workflows, or
agent runs.

The initial API is `createEvidenceCapsule(directory, input)` and
`verifyEvidenceCapsule(directory)` from `src/evidence/capsule.ts`. Run
`npm run capsule:demo` for a keyless, offline example. It creates a temporary
capsule, verifies an intact artifact, modifies it, and demonstrates rejection.
No model call, account, credential, or network access is used.

Example capsule layout:

```text
capsule/
  manifest.json
  results/tests.txt
```

The verifier detects accidental or adversarial artifact changes relative to
the manifest. **It does not authenticate who created the manifest**: a party
able to rewrite both a manifest and its hashes can forge a new internally
consistent capsule. Do not treat local SHA-256 digests as signatures, trusted
timestamps, proof of complete history, or proof that a claimed test really
ran. Signed attestations, trusted CI identity, provenance policy, and external
append-only anchoring are future hardening work. Keep secrets and sensitive
source out of capsules unless explicitly intended for disclosure.
