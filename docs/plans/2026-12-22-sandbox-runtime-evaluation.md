# Design Note: Evaluating `@anthropic-ai/sandbox-runtime` for `orgrt` Confinement

- **Date:** 2026-12-22
- **Status:** Proposal / Spike Plan
- **Related:** Opportunity 4 (Default-Deny Network Egress & Shared OS Sandbox Runtime), `packages/@monomind/cli/src/orgrt/egress-proxy.ts`

---

## 1. Why Evaluate a Replacement?

`packages/@monomind/cli/src/orgrt/` currently maintains **~4,060 LOC across 19 confinement modules** (`authority-mask.ts`, `authority-mask-seatbelt.ts`, `authority-mask-seatbelt-ipc.ts`, `authority-mask-win32*.ts`, `role-sandbox*.ts`, `host-ipc-mask.ts`, `host-isolation.ts`, `exec-deny*.ts`, `home-write-deny.ts`, `sandbox-stubs*.ts`, `sandbox-deny-write.ts`, `ssh-system-view.ts`, `cli-sandbox.ts`).

That custom layer carries two recurring costs:

1. **Host-level egress gap for non-Claude and `vercel` `builtin_tools: true` roles:** The new `EgressProxyServer` (`egress-proxy.ts`) enforces `policy.network.allowDomains` via `HTTP_PROXY`/`HTTPS_PROXY`, which well-behaved clients respect — but a process inside `authorityMask` retains host network access (`bwrap` without `--unshare-net`, Seatbelt without `(deny network-outbound)`), so a hostile or misbehaving subprocess can bypass the proxy by opening raw sockets directly.
2. **Ongoing platform maintenance:** Nested Seatbelt failures, Linux `bwrap` stub/mount-point ordering workarounds (`sandbox-stubs*.ts`, `sandbox-deny-write.ts`, `#323`, `#498`, `#527`), and OS-specific IPC/socket filtering require continuous maintenance outside Monomind's core value proposition.

`@anthropic-ai/sandbox-runtime` (`srt`, Apache 2.0) is the extracted OS sandbox runtime behind Claude Code: it combines macOS Seatbelt and Linux bubblewrap + `socat` network-namespace isolation with a host-side HTTP/SOCKS5 domain-allowlist proxy, exposing a programmatic TypeScript API (`SandboxManager.initialize(...)`, `SandboxManager.wrapWithSandbox(cmd)`).

---

## 2. Capability & Gap Comparison

| Requirement in `orgrt` | Current Custom Confinement | `@anthropic-ai/sandbox-runtime` | Gap / Risk |
|---|---|---|---|
| **Kernel-enforced network egress allowlist** | Claude SDK sandbox only; non-Claude + `vercel` `builtin_tools` rely on `HTTP_PROXY` env only | Linux `bwrap --unshare-net` + `socat` bridge to host proxy; macOS Seatbelt denies outbound network except loopback proxy | **Major win** — closes raw-socket proxy bypass for all macOS/Linux runners |
| **Readable/writable filesystem rules** | Custom bwrap bind mounts + Seatbelt profiles + `sandbox-stubs.ts` | `filesystem.allowWrite`, `denyWrite`, `denyRead` on macOS & Linux | **Verify** — must check whether `srt` supports writable child workdirs beneath read-only `.monomind/orgs/` (the exact limitation noted in `authority-mask.ts` for the Claude SDK sandbox) |
| **Rename/unlink protection of mount ancestors (`#498`, `#527`)** | `orgsMountPoints`, `operatorMountPoints`, Seatbelt `file-write-unlink` | Partial (`denyWrite` ancestor protection on Seatbelt; bwrap bind mounts on Linux) | **Verify** — test whether a role can `mv .monomind/orgs` aside under `srt` |
| **Authority & credential hiding (`~/.monomind/orgrt-operator`, `dashboard-auth`, mail isolation)** | Empty `--tmpfs` over dirs (Linux) / `(deny file-read*)` (macOS) | `denyRead` rules | **Verify** — confirm newly created files inside `denyRead` dirs after startup stay hidden |
| **Linux PID/IPC & host socket masking (`host-ipc-mask.ts`, `ssh-system-view.ts`)** | `--unshare-pid`, `--unshare-ipc`, empty `$XDG_RUNTIME_DIR`, D-Bus/Docker/agent socket masks | `allowUnixSockets` / `allowAllUnixSockets` | **Medium gap** — `srt` focuses on filesystem + network; check PID/IPC namespace & D-Bus keyring behaviour (see also `agy` auth issue in `2026-12-org-runtime-improvements.md`) |
| **`denyExec` & `homeWriteAllow` overlay** | `exec-deny.ts`, `home-write-deny.ts` (bwrap `--ro-bind /dev/null` and overlayfs) | Not built into `srt` | **Keep thin wrapper** or layer only for roles that set `denyExec` / `homeWriteAllow` |
| **Native Windows** | `authority-mask-win32.ts` (restricted token + marker SIDs + Job Object) | **Not supported** (macOS + Linux only) | **Must keep** `authority-mask-win32.ts` for native Windows |
| **Blocked-host observability on `OrgBus`** | `EgressProxyServer` emits `egress-blocked` with `org sign` hint | `srt` owns its internal proxy; violation callbacks / stderr logs | **Verify** — check whether `srt` supports a custom proxy URL or violation callback so `OrgBus` still gets structured `egress-blocked` events |

---

## 3. Integration & Compatibility Notes

- **Schema stability:** Keeping `policy.network.allowDomains` and `policy.network.presets` as the signed org-definition contract means migrating the enforcement backend from `EgressProxyServer` + custom mask to `@anthropic-ai/sandbox-runtime` requires **zero org JSON schema changes**.
- **Nested sandboxing:** Claude Code (`ClaudeAgentRunner`) already embeds the same sandbox machinery via `@anthropic-ai/claude-agent-sdk`. Wrapping `ClaudeAgentRunner` in `srt` would double-nest Seatbelt/bwrap (which fails on macOS). Therefore `srt` should target:
  1. `vercel` roles with `builtin_tools: true` (`vercel-builtin-tools.ts` `Bash` tool), and
  2. Non-Claude subprocess runners (`codex`, `opencode`, `acp`, `antigravity`, `kimicode`, `qwen`, `grok`, `aider`, `cline`, etc.) where `authorityMask` currently wraps process launch.
- **Dependency posture:** Install `@anthropic-ai/sandbox-runtime` as an `optionalDependency` (matching existing optional runtime packages) with explicit `sandboxAvailability()` detection and clean fallback to our host-side `EgressProxyServer` + `authorityMask` when unavailable.

---

## 4. Recommended Spike Plan & Go/No-Go Criteria

1. **Phase 1 — Prototype behind `MONOMIND_SANDBOX_BACKEND=srt` (1–2 days):**
   - Wire `SandboxManager.wrapWithSandbox` into `vercel-builtin-tools.ts` (`Bash`) first — narrowest blast radius, no nested CLI sandbox, already passes through `policy.ts`.
   - Map `resolveRoleEgressAllowlist()` directly into `srt`'s `network.allowedDomains` (or pass `EgressProxyServer` if `srt` supports an external proxy endpoint).
2. **Phase 2 — Security Invariant Test Suite (1 day):**
   - Run the existing `authority-mask` and `org-authority-files` security tests against the `srt` backend on both macOS (Seatbelt) and Linux (`bwrap` + `socat`):
     - Cannot read `~/.monomind/orgrt-operator` or `~/.monomind/dashboard-auth` (including files created post-start).
     - Cannot write or rename `.monomind/orgs/<org>.json`, while still writing to the role's workspace/worktree.
     - Raw `curl --noproxy '*'` / Node `net.connect()` to a non-allowlisted host fails closed (verifying kernel egress enforcement beyond `HTTP_PROXY`).
     - Blocked host triggers a structured `OrgBus` `egress-blocked` audit event with an actionable allowlist hint.
3. **Go / No-Go Gate:**
   - **Go** if all four invariants pass on macOS + Linux with `<50ms` per-command overhead for `vercel` `builtin_tools` and no regression on `codex`/`opencode`/`acp` auth flows.
   - **No-Go / Hybrid** if `srt` cannot enforce read-only `.monomind/orgs/` with writable child workdirs or lacks blocked-host callbacks; in that case, adopt only `srt`'s network-namespace + `socat` bridge (or add `--unshare-net` + `socat` to `authority-mask.ts` + Seatbelt `(deny network-outbound) (allow network-outbound (to ip "localhost:<proxyPort>"))`) while retaining `EgressProxyServer` as the single host-side policy engine and `OrgBus` emitter.
