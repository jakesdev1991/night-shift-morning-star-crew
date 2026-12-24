# Security model
Status labels: implemented / tested / demonstrated / planned. Never claim production readiness from unit tests.
- Candidate-controlled commands (typecheck/tests) run inside bubblewrap: read-only root, writable worktree only, --unshare-net, --unshare-pid/ipc/uts, env allowlist (no provider credentials), fail closed if bwrap unavailable unless NIGHT_SHIFT_ALLOW_UNSANDBOXED=1 supervised opt-out. Implemented+tested 2026-12-24.
- Broker state writes are cross-process locked (atomic mkdir lock, unique tmp, rename). Full transactional SQLite authority: planned. Single state file still requires lock discipline; provider-side spend ceiling remains operator responsibility.
- Tirion sandbox: PID namespace added; network stays for broker proxy (documented limitation, planned proxy-only restriction).
- Scoring: correctness/security are hard gates; impact is path breadth, not line count.
