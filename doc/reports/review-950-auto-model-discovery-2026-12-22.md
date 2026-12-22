# Review Report: `feat/950-auto-model-discovery` (`w/950`, Issue #950)

**Date:** 2026-12-22  
**Branch reviewed:** `w/950` (base copy of `feat/950-auto-model-discovery` at `7d2a9aafa`, merged with `main` at `1d8948011`)  
**Verdict (original branch before fixes):** **CHANGES-NEEDED**  
**Verdict (current `w/950` after fixes committed here):** **APPROVE**  
**Resolves #950:** **Partially** — resolves the core root causes (host-side live Claude discovery, version-aware cache invalidation across `claude`/`codex`/`antigravity`, `LATEST_FLOOR` 5.6 update, transparent `filtered` reporting and `--include-superseded`). Leaves two secondary items from #950's proposed direction as follow-ups: provider `/v1/models` API probing and bumping the pinned `@anthropic-ai/claude-agent-sdk` (`0.3.332` / `2.1.332`), plus documenting `filtered`/`--include-superseded` in `doc/agent-exec-protocol.md` §12.

---

## 1. Security Review (`claude-sdk` Trust Rules)

Reference trust model: `doc/concepts/org-runtime.md:49` (**READ**), `packages/@monomind/cli/src/orgrt/claude-sdk.ts:18-36` (**READ**). Org daemons run `claude` outside every role sandbox, so automatic discovery must only trust root-owned system installs; user-installed `$HOME` binaries are only trusted when explicitly opted in via `--claude-path` / `MONOMIND_CLAUDE_PATH` / `config claude.path` (where `protectedClaudeBinary()` mounts them read-only for roles).

### Defects found on the unreviewed branch (all fixed with failing tests first)

1. **CRITICAL — Unsandboxed org daemon executed `$HOME/claude` during `prepareOrgStart`:**
   - **READ** `packages/@monomind/cli/src/orgrt/org-start-steps.ts:100-104`, `packages/@monomind/cli/src/orgrt/agent-models.ts:236,309-310,340` (pre-fix).
   - `listClaudeViaSdk` / `listAllRuntimeModels` set `allowUserInstall = !env.MONOMIND_ORG_ROLE` unconditionally. Because `prepareOrgStart` runs in the unsandboxed org daemon with `MONOMIND_ORG_ROLE` unset, calling `refreshLatestModels` -> `runtimeModelIds('claude')` -> `listRuntimeModels('claude')` caused the org daemon itself to discover and execute `~/.local/bin/claude` / `~/.claude/local/claude` (which `protectedClaudeBinary()` does not protect when no explicit path is set) — even before `plantWatch.check()` ran.
   - **Fix:** `allowUserInstall` is now explicit opt-in on `ListOpts` (default `false`). `runtimeModelIds()` keeps `allowUserInstall: false`, so org daemons never trust or execute `$HOME/claude`. Only the operator CLI `commands/agent-models.ts` opts in for `runtime === 'claude'`.

2. **HIGH — Incomplete role-context guard (`MONOMIND_ORG_ROLE` only, not enforced inside `claude-sdk.ts`):**
   - **READ** `packages/@monomind/cli/src/orgrt/agent-models.ts:236,340` (pre-fix) vs `packages/@monomind/cli/src/orgrt/org-signature.ts:457-467` (`ROLE_CONTEXT_MARKERS`).
   - Only `MONOMIND_ORG_ROLE` was checked, missing `MONOMIND_SDK_AGENT`, `MONOMIND_AGENT_EXEC`, `MONOMIND_CLINE_TURN`, and `MONOMIND_AIDER`, and `findInstalledClaude` / `loadClaudeSdk` did not enforce the guard themselves.
   - **Fix:** Both `agent-models.ts` and `claude-sdk.ts` (`findInstalledClaude`, `loadClaudeSdk`) now clamp `allowUserInstall` to `false` whenever `roleContextMarker(env)` is truthy.

3. **HIGH — `allowUserInstall` reused `badExplicitBinary()`, accepting binaries in `cwd`, temp dirs, and group/other-writable parent directories:**
   - **READ** `packages/@monomind/cli/src/orgrt/claude-sdk.ts:191-193`, `packages/@monomind/cli/src/orgrt/claude-sdk-checks.ts:71-78` (pre-fix).
   - `badExplicitBinary()` only `stat`s the target file (appropriate for an explicit operator path, not automatic discovery). It accepted binaries under `cwd` (e.g., an untrusted git checkout under `$HOME`), `/tmp`, `/var/tmp`, `/dev/shm`, group/other-writable parent directories, and when running as root or without POSIX uids.
   - **Fix:** Added `badUserInstalledBinary()` in `packages/@monomind/cli/src/orgrt/claude-sdk-checks.ts`, which refuses unknown uid / root, rejects any binary under non-home `roleWritableRoots` (including `cwd` even inside `$HOME`, and temp dirs), and walks every ancestor directory up to `/` verifying ownership (`uid` or root) and no group/other write bits (`0o022`).

4. **HIGH — `loadClaudeSdk(..., { allowUserInstall: true })` poisoned `~/.monomind/deps` with a binary-less SDK and shared a single cache slot:**
   - **READ** `packages/@monomind/cli/src/orgrt/claude-sdk.ts:342-436`, `packages/@monomind/cli/src/orgrt/role-deps.ts:44-49` (pre-fix).
   - When `allowUserInstall` accepted a `$HOME` binary, `sdkLoadOptions(found)` returned `{ withoutSdkBinary: true }`, installing `@anthropic-ai/claude-agent-sdk` without its bundled binary. Because `defaultRoleDepsProbe().sdkPresent()` passes `withoutSdkBinary: true`, subsequent org starts treated the SDK as present and failed inside read-only role sandboxes. Additionally, a single `claudeSdk` module variable thrashed whenever strict and `allowUserInstall` loads alternated.
   - **Fix:** `InstalledClaude.userInstall` marks binaries accepted solely via `allowUserInstall`; `sdkLoadOptions()` only sets `withoutSdkBinary: true` for explicit or system-installed binaries. `loadClaudeSdk()` now caches per selection key in `Map<string, Promise<ClaudeSdk>>`.

### Verified intact trust boundaries
- **READ** `packages/@monomind/cli/src/orgrt/agent-runner-claude.ts:60` — `ClaudeAgentRunner` calls `loadClaudeSdk()` with default `allowUserInstall = false`.
- **READ** `packages/@monomind/cli/src/orgrt/role-deps.ts:48` — host pre-install calls `loadClaudeSdk()` with default `allowUserInstall = false`.
- **READ** `packages/@monomind/cli/src/orgrt/runner-registry.ts:234` and `packages/@monomind/cli/src/commands/doctor-env-checks.ts:446` — `agent scan` and `doctor` call `claudeCodeInfo()` with default `allowUserInstall = false`.
- **MEASURED** `node packages/@monomind/cli/bin/cli.js agent scan --json` (isolated temp HOME) reported `{"used":"bundled","version":"2.1.332","skipped":[]}`.

---

## 2. Correctness Review

### 2.1 Binary-upgrade cache invalidation
- **Defect found (CRITICAL):** **READ** `packages/@monomind/cli/src/orgrt/org-start-steps.ts:100-104` and `packages/@monomind/cli/src/commands/agent-models.ts:70-72` (pre-fix). `refreshLatestModels` gained a `version` callback in `latest-models.ts`, but its only real caller (`org-start-steps.ts`) never passed `version`, and `commands/agent-models.ts` only passed `version` for `claude` (never `codex` or `antigravity`). Binary-upgrade invalidation was effectively dead outside unit tests.
- **Defect found (HIGH):** **READ** `packages/@monomind/cli/src/latest-models.ts:256-274` (pre-fix). If host `monomind agent models --runtime claude` discovered newer models via user-installed `claude 2.1.355` and recorded `_versions.claude = "2.1.355"`, a subsequent org start running strict bundled SDK `2.1.332` saw `"2.1.332" !== "2.1.355"` and overwrote the fresher catalog with the stale `2.1.332` list.
- **Fix:** Added side-effect-free `runtimeBinaryVersion()` in `packages/@monomind/cli/src/orgrt/agent-models.ts` (uses `claudeCodeInfo` with strict default for Claude, `versionFromInstall` for package-managed binaries, and `bin:<size>:<mtime>` stat fingerprint for standalone binaries — zero untrusted spawns, <1 ms), wired it into `org-start-steps.ts` and `commands/agent-models.ts`, and added `semverOlder()` protection in `refreshLatestModels()` so an older bundled SDK never downgrades a fresher host-discovered catalog.

### 2.2 Filtering and `--include-superseded`
- **READ** `packages/@monomind/cli/src/orgrt/agent-models.ts:119-145,279-305`, `packages/@monomind/cli/src/commands/agent-models.ts:15-31,64-112`, `packages/@monomind/cli/src/shared/model-guard.ts`.
- Policy-blocked models (`fable`, `astra`) are unconditionally removed by `withoutBlockedModels()` even when `--include-superseded` is set, and recorded in `filtered` with `reason: 'blocked'`.
- Superseded concrete models are dropped into `filtered` with `reason: 'superseded'` and `replaced_by` unless `--include-superseded` is passed (or Claude targets a third-party endpoint). Aliases stay and have `resolved_id` updated to the newest version when not including superseded models.
- `filtered` is omitted from JSON when empty; human-readable table output appends a concise note and only suggests `--include-superseded` when superseded models were hidden.

### 2.3 Missing or offline runtimes
- **READ** `packages/@monomind/cli/src/orgrt/agent-models.ts:357-404`, `packages/@monomind/cli/src/commands/agent-models.ts:65-80`, `packages/@monomind/cli/src/latest-models.ts:260-275`.
- Missing binaries return `error: { code: 'missing-binary' }`, exit 1, and do not overwrite `latest-models.json`.
- Offline / failed CLI or SDK calls return `error: { code: 'list-failed' }`, exit 1, and preserve both the prior catalog entry and prior `_versions[runtime]` so a later run retries.
- **MEASURED** in isolated temp HOME (`MONOMIND_NO_AUTO_INSTALL=1`, `MONOMIND_MODEL_REFRESH=0`):
  - `agent models --runtime codex --json` -> `error.code: "missing-binary"`, exit 1.
  - `agent models --runtime crush --json` -> `supported: false, models: []`, exit 0.
  - `agent models --runtime nope --json` -> `error.code: "unknown-runtime"`, exit 2.

### 2.4 No slowdown of commands that do not list models
- **READ** `packages/@monomind/cli/src/orgrt/claude-sdk.ts`, `packages/@monomind/cli/src/orgrt/agent-models.ts`, `packages/@monomind/cli/src/orgrt/org-start-steps.ts` — Claude SDK and `agent-models.ts` remain lazily imported; `runtimeBinaryVersion()` does filesystem/stat reads only for `codex`/`antigravity` and skips `$HOME/claude` without spawning `--version` under strict org-daemon defaults.
- **MEASURED** (isolated temp HOME, `main` checkout CLI vs built `w/950` CLI):
  - `main --version`: 95 ms / 112 ms vs `w/950 --version`: 108 ms / 80 ms.
  - `main --help`: 165 ms vs `w/950 --help`: 119 ms.
  - `main agent scan --json`: 899 ms vs `w/950 agent scan --json`: 776 ms.

### 2.5 `LATEST_FLOOR` for the 5.6 family
- **READ** `packages/@monomind/cli/src/latest-models.ts:86-96` — `w/950` already raised `LATEST_FLOOR.claude.opus` to `'claude-opus-5-6'` and `LATEST_FLOOR.claude.sonnet` to `'claude-sonnet-5-6'` (leaving `haiku` at `'claude-haiku-5-5'`).
- **Defects found (4 failing existing tests on unreviewed `w/950`):**
  1. `tests/orgrt/release-org-config.test.ts:180` — failed with 10 outdated-model warnings because `config/orgs/release.json` and `.monomind/orgs/release.json` still pinned `claude-sonnet-5-5`. Updated both byte-identical configs and the test expectation at `tests/orgrt/release-org-config.test.ts:168` to `claude-sonnet-5-6`.
  2. `packages/@monomind/cli/src/__tests__/agent-test.test.ts:95-97` — failed because `'claude-sonnet-5-5'` was now superseded. Updated to `latestModel('claude', 'sonnet')`.
  3. `packages/@monomind/cli/__tests__/orgrt/validate-checklist.test.ts:16-17` — failed because the clean-org fixture pinned `5-5`. Updated to `latestModel('claude', 'opus')` and `latestModel('claude', 'sonnet')`.
  4. `tests/orgrt/org-config-home-paths.test.ts:81` — failed because `packages/@monomind/cli/src/__tests__/agent-models-discovery.test.ts:36` contained a literal `op` home-path prefix (not in `PLACEHOLDER_USERS`). Updated to `/home/user/`.
- **Pricing check (READ + MEASURED):** `packages/@monomind/cli/src/pricing/model-pricing.ts` uses prefix fallback (`claude-sonnet-5`, `claude-opus-5`) for `getModelPrice`; `model-pricing-aliases.test.ts` (6/6) and `pricing-parity.test.ts` (6/6) pass unchanged.

---

## 3. Verification Summary (All MEASURED after final edits)

- `git merge main --no-edit` — clean merge (no conflicts).
- `pnpm install --no-frozen-lockfile && git checkout -q pnpm-lock.yaml` — succeeded.
- `pnpm run build` — exit 0 (all 9 workspace packages built).
- `pnpm run typecheck` (`tsc --noEmit -p tsconfig.json`) — exit 0.
- `pnpm run lint` (`biome check`) — exit 0 (0 errors).
- `pnpm exec vitest run --config vitest.workspace.ts --maxWorkers=4 <24 related test files>` — **24 passed (24), 409 passed (409)**, real-home guard clean.
- `pnpm exec vitest run --maxWorkers=4 tests/security/` — **16 passed (16), 162 passed (162)**, real-home guard clean.
