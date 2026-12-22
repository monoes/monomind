# Org Runtime & Release Reliability Improvement Plan

**Date:** 2026-12-22  
**Scope:** Research-only audit of `packages/@monomind/cli/src/orgrt/`, release scripts (`scripts/release-lock.mjs`, `scripts/tag-release.mjs`), `.monomind/orgs/release.json`, `.monomind/org-skills/release-*`, `doc/concepts/org-runtime.md`, and recent git history.  
**Goal:** Confirm or refute the week's incident evidence and rank concrete, actionable improvements for org runtime and release reliability.

---

## Summary of Evidence Verification

| # | Incident / Claim | Verdict | Primary Evidence |
|---|---|---|---|
| 1 | Antigravity (`agy`) org roles cannot log in because each role gets its own `HOME` (`.monomind/orgs/<org>/runner/<role>/rt-antigravity`) and `agy` keeps its OAuth token in `HOME` | **CONFIRMED** (and compounded on Linux: the authority mask also hides `DBUS_SESSION_BUS_ADDRESS` and `$XDG_RUNTIME_DIR`) | `packages/@monomind/cli/src/orgrt/documents/runtime-isolation.ts:97-109,296-355`, `packages/@monomind/cli/src/orgrt/documents/copy-inventory.ts:56-57,100-116`, `packages/@monomind/cli/src/orgrt/host-ipc-mask.ts:63,182,193-196,267-279` |
| 2 | 2026-12-21 release run idle-stopped with one task left without calling `org_complete` while `v2.33.0` was tagged by someone else on the same machine: is there a release lock, and does the org check `origin` for new tags mid-run? | **CONFIRMED** — a release lock exists (`scripts/release-lock.mjs`), but ONLY `release-captain` calls it; `scripts/tag-release.mjs`, git hooks, and `org run` never check it. The org fetches `origin --tags` only once in `SETUP` and never checks `origin` mid-run until `PUBLISH`. | `scripts/release-lock.mjs:1-328`, `scripts/tag-release.mjs:1-41`, `.monomind/org-skills/release-captain-ops/SKILL.md:11-15`, `.monomind/org-skills/release-preflight-setup/SKILL.md:21`, `.monomind/org-skills/release-publish/SKILL.md:14`, `packages/@monomind/cli/src/orgrt/idle-watchdog.ts:127-143,289-338`, `packages/@monomind/cli/src/orgrt/org-stop.ts:204-215` |
| 3 | The org started roles where `budget_usd` cannot close a role on `agy` (no USD reported) | **CONFIRMED** (and affects 9 unpriced runtimes, not just `codex`/`antigravity`) | `packages/@monomind/cli/src/orgrt/antigravity-runner.ts:163-164,192-197,225-230`, `packages/@monomind/cli/src/orgrt/validate-checklist.ts:50-51,197-203`, `packages/@monomind/cli/src/orgrt/org-start-steps.ts:249-254`, `packages/@monomind/cli/src/orgrt/org-start.ts:227-228`, `packages/@monomind/cli/src/orgrt/documents/section-budget-findings.ts:57,258-269` |

---

## Ranked Findings & Proposed Changes

### 1. Antigravity (`agy`) roles cannot authenticate inside private `HOME` (`rt-antigravity`) and Linux mask blocks D-Bus

- **Severity:** Critical
- **Effort:** M
- **Status:** Confirmed (Evidence #1)
- **Evidence:**
  - `packages/@monomind/cli/src/orgrt/documents/copy-inventory.ts:56-57` and `100-116`: In sections orgs, `runtimeIsolationEnv()` gives every `private-home` runtime its own directory at `<orgDir>/runner/<role>/rt-<runtime>` (wired into role launch via `packages/@monomind/cli/src/orgrt/documents/role-protection.ts:89` and `packages/@monomind/cli/src/orgrt/session-stream.ts:154`).
  - `packages/@monomind/cli/src/orgrt/documents/runtime-isolation.ts:97-109`: `RUNTIME_ISOLATION.antigravity` specifies `strategy: 'private-home'` and `authFiles: [GIT_CONFIG]` (only `.gitconfig` is symlinked). `isolationEnv()` (`runtime-isolation.ts:296-313`) overrides `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` to `rt-antigravity`.
  - `packages/@monomind/cli/src/orgrt/documents/runtime-isolation.ts:107`: The registry note assumes `"login lives in the desktop keyring over D-Bus (no credential file): the session bus variable is inherited, so no staging is needed or possible; without it agy reports 'authentication failed'"`.
  - **Double failure:**
    1. On **macOS** and headless setups (or `agy` versions storing OAuth tokens under `$HOME`), moving `HOME` to `rt-antigravity` hides the OAuth credential file, and `stageAuthFiles()` (`runtime-isolation.ts:327-355`) stages nothing for `agy` except `.gitconfig`.
    2. On **Linux** with the bubblewrap authority mask enabled, `packages/@monomind/cli/src/orgrt/host-ipc-mask.ts:63` explicitly lists `'DBUS_SESSION_BUS_ADDRESS'` in `SOCKET_VARS`, and `hostIpcPaths()`/`hostIpcArgs()` (`host-ipc-mask.ts:182,193-196,267-279`) empties `$XDG_RUNTIME_DIR` (`--tmpfs`) and masks the D-Bus socket (`--ro-bind /dev/null`). Thus the D-Bus keyring assumption in `runtime-isolation.ts:107` fails even on Linux desktops unless `host_isolation: "off"` is set.
- **Concrete Proposed Change:**
  1. Add a supported, opt-in mechanism to pass a dedicated `agy` login directory/file into `rt-antigravity` — e.g. `MONOMIND_AGY_AUTH_DIR` (or an operator-configured path under `~/.monomind/auth/antigravity/` created via a dedicated `HOME=~/.monomind/auth/antigravity agy` login) that `stageAuthFiles()` symlinks (or bind-mounts read-only inside the authority mask) into `<orgDir>/runner/<role>/rt-antigravity/<agy-auth-path>`, without exposing the operator's real `$HOME` or sharing `.gemini/antigravity-cli` transcripts between roles.
  2. Add a fail-fast auth preflight check in `packages/@monomind/cli/src/orgrt/documents/preflight.ts` for `antigravity` roles when `strategy === 'private-home'` (and on Linux when the authority mask is active and hides D-Bus) that surfaces an actionable login setup error before spawning roles.
  3. Correct the misleading D-Bus note in `packages/@monomind/cli/src/orgrt/documents/runtime-isolation.ts:107`.

---

### 2. Release lock is advisory-only and release orgs never detect new `origin` tags or moved `origin/main` mid-run

- **Severity:** High
- **Effort:** M
- **Status:** Confirmed (Evidence #2)
- **Evidence:**
  - **Release lock gaps:**
    - `scripts/release-lock.mjs:1-328` implements an atomic clone-wide lock at `~/.monomind/release-locks/<repo>-<hash>.lock` (and `packages/@monomind/cli/src/orgrt/operator-protected-paths.ts:78,96` explicitly keeps `release-locks` writable for masked roles).
    - However, **only** `.monomind/org-skills/release-captain-ops/SKILL.md:11,15` invokes `scripts/release-lock.mjs`.
    - `scripts/tag-release.mjs:1-41` never checks `scripts/release-lock.mjs`.
    - `.githooks/` contains only `commit-msg` and `pre-commit` — there is no `pre-push` hook checking `release-lock.mjs` before pushing `refs/tags/v*` or `refs/heads/main`. As a result, `ab96bd3c0` (`chore(release): publish 2.33.0`, tagged `v2.33.0` on 2026-12-21) bypassed the lock completely.
    - When a release org ends via `idle-stop` (`packages/@monomind/cli/src/orgrt/idle-watchdog.ts:138`), CLEAN UP never runs and `release-lock.mjs release` is never called; the lock remains on disk until a future `acquire` detects `endedInBus()` (`scripts/release-lock.mjs:159,173-184`).
  - **No mid-run `origin` / tag check:**
    - `.monomind/org-skills/release-preflight-setup/SKILL.md:21` runs `git -C ORG_ROOT fetch origin --tags` **once** during `SETUP`.
    - Nothing checks `origin` for new tags or a moved `origin/main` during BUILD, TESTS, QA, FIX, DOCS, PREP, or FINAL GATE. The next fetch is at the very end in `PUBLISH` (`.monomind/org-skills/release-publish/SKILL.md:14`: `git -C SRC fetch origin`), after the entire release pipeline has already run — and even that does not check whether `v<VERSION>` already exists on `origin`.
    - `packages/@monomind/cli/src/orgrt/org-start.ts:392-415` (`stale_base_threshold`) only runs once at org start, only when `cwd === daemon.root`, never fetches `origin`, never checks tags, and `.monomind/orgs/release.json:7-22` does not enable it.
- **Concrete Proposed Change:**
  1. Have `scripts/tag-release.mjs` run `node scripts/release-lock.mjs status` and refuse (exit 3) when a live release lock is held (with an explicit `--ignore-lock` escape hatch).
  2. Add a `.githooks/pre-push` hook (installed by `scripts/install-hooks.mjs`) that checks `scripts/release-lock.mjs status` whenever pushing `refs/tags/v*` or `refs/heads/main`, blocking manual/parallel releases from the same clone unless `MONOMIND_ORG_RUN` matches the lock holder or `MONOMIND_IGNORE_RELEASE_LOCK=1` is set.
  3. Add a fast `git ls-remote --tags origin "refs/tags/v*"` + `git ls-remote origin refs/heads/main` check to `release-captain`'s pipeline before `PREP` and before `FINAL GATE` (and optionally as a periodic check in `orgrt`). If `v<VERSION>` already exists on `origin` or `origin/main` moved past the target SHA, abort cleanly: run CLEAN UP, release the lock, and call `org_complete` (`outcome: 'partial'`, `blocker: 'external'`, `blockerDetail` naming the new tag/SHA).

---

### 3. `budget_usd` cannot close `antigravity` (or 8 other unpriced runtimes), yet `org run` starts them with only a silent bus warning

- **Severity:** High
- **Effort:** S
- **Status:** Confirmed (Evidence #3)
- **Evidence:**
  - `packages/@monomind/cli/src/orgrt/antigravity-runner.ts:163-164,192-197,225-230` and `packages/@monomind/cli/src/orgrt/runner-usage.ts:106-119`: `AntigravityAgentRunner` emits token counts only (`input_tokens`, `output_tokens`, `cache_read_input_tokens`), never `cost_usd`. Therefore `policy.usageUsd` stays `0` and `policy.overBudgetUsd` (`packages/@monomind/cli/src/orgrt/budget-closure.ts:36-37`) can never trigger.
  - `packages/@monomind/cli/src/orgrt/validate-checklist.ts:50-51,197-203`: `#4` emits only a **warning** (not an error) when `budget_usd` is set on `codex` or `antigravity`.
  - `packages/@monomind/cli/src/orgrt/org-start-steps.ts:249-254` and `packages/@monomind/cli/src/orgrt/org-start.ts:227-228`: `startOrg` refuses only `checklist.errors`. `checklist.warnings` are written solely as `checklist-warning` bus events and are **never printed to stderr** at `org run` start (unlike `pushWarning` at `org-start-steps.ts:138` and `host_isolation` at `org-start-steps.ts:135-136`).
  - `packages/@monomind/cli/src/orgrt/documents/section-budget-findings.ts:57,258-269`: `UNPRICED_RUNNER` is an error **only** when `sections.<name>.budget` is declared (`allocating === true`). Orgs like `.monomind/orgs/release.json` (which sets per-role `budget_usd` on all 10 roles at lines 72–528, without `sections.<name>.budget`) bypass `UNPRICED_RUNNER` completely.
  - **Incomplete list:** `UNPRICED_RUNTIMES` (`validate-checklist.ts:51`) and `UNPRICED_RUNNERS` (`section-budget-findings.ts:57`) list only `['codex', 'antigravity']`, omitting 7 other runners that never emit `cost_usd`: `copilot` (`copilot-runner.ts:76`), `hermes` (`hermes-runner.ts:96`), `kimicode`, `qwen`, `qwen-rpc`, `crush`, and `dsh`.
- **Concrete Proposed Change:**
  1. Centralize `UNPRICED_RUNTIMES` in one module (e.g. `runner-specs.ts`) covering all 9 runners that never report `cost_usd`.
  2. In `validate-checklist.ts`, escalate `budget_usd` on an unpriced role to an **error** whenever the role has no explicit `budget_tokens` (so the operator cannot mistakenly believe USD spend is capped).
  3. Print `checklistWarnings` to `stderr` in `org-start-steps.ts:249-254` (just like `pushWarning`) so operators actually see them when running `monomind org run`.
  4. *(Optional follow-up, Effort: M)* Add opt-in estimated USD metering via `pricing/model-pricing.ts` (matching `agent-test.ts:114-121`) for unpriced CLIs when a known model price exists, flagged `cost_estimated: true`.

---

### 4. `idle-stop` gives neither the boss (on nudge) nor the operator (on stop) the stuck task list

- **Severity:** Medium
- **Effort:** S
- **Status:** Confirmed (Evidence #2 & #4)
- **Evidence:**
  - `packages/@monomind/cli/src/orgrt/idle-watchdog.ts:327-334`: The `[watchdog]` nudge tells the boss to `"Check org_tasks first"` without listing which tasks are still open, their status (`ready`/`running`/`blocked`), assignee, or how long they have been silent — forcing an extra tool round (which fails if the boss is near context/budget limits or stalled).
  - `packages/@monomind/cli/src/orgrt/org-stop.ts:204-215`: When `idle-stop` fires, `org-stopped` logs only the integer count (`(idle-stop, 1 task(s) left)`), not the task ID, title, status, or assignee, making post-mortems require digging through `runtime.json` or `bus.jsonl`.
- **Concrete Proposed Change:**
  1. Append a concise summary of non-terminal tasks (`id`, `status`, `assignee`, `title`, silent duration) directly to the `[watchdog]` nudge message in `idle-watchdog.ts:327-334`.
  2. Include `openTasks: [{ id, title, status, assignee }]` in the `org-stopped` event `data` and render the first few in `msg` in `org-stop.ts:204-215`.

---

### 5. `stale_base_threshold` never fetches upstream and is skipped for `worktree` / `isolated` workspaces

- **Severity:** Medium
- **Effort:** S
- **Status:** Confirmed (Evidence #4)
- **Evidence:**
  - `packages/@monomind/cli/src/orgrt/org-start.ts:392-415`: Only runs when `cwd === daemon.root` (skipping `workspace: 'worktree'`, `'worktree-per-role'`, and `'isolated'`), executes `git rev-list --count HEAD..@{upstream}` without fetching `origin` (so stale local remote-tracking refs report `0` commits behind), emits only a bus event (no stderr warning), and silently swallows all errors.
- **Concrete Proposed Change:**
  - Use a bounded `git ls-remote origin HEAD` (or opt-in `stale_base_fetch: true`) against `daemon.root` regardless of `workspace` mode, and print a stderr warning when `HEAD` is behind upstream or when `origin/main` has diverged.

---

### 6. `StateDetector.checkIdle()` is dead code and Windows `codex` still forces org-wide `host_isolation: "off"`

- **Severity:** Medium
- **Effort:** M
- **Status:** Confirmed (Evidence #4 — from `doc/concepts/org-runtime.md` & recent git log)
- **Evidence:**
  - `doc/concepts/org-runtime.md:1079-1082` and `packages/@monomind/cli/src/orgrt/state-detector.ts:64`: `StateDetector.checkIdle()` is designed to transition stale `working`/`tool-call` states back to `idle` after 30s, but **no caller invokes it anywhere in `orgrt`**. Roles stay stuck displaying `working` or `tool-call` in status/dashboard views.
  - Commit `a296c7b92` (`#934`), `packages/@monomind/cli/src/orgrt/documents/preflight.ts:104-122`, and `doc/concepts/org-runtime.md:992-1028`: On native Windows, `codex` roles fail HTTPS via Schannel (`SEC_E_NO_CREDENTIALS`) under the restricted-token mask, forcing operators to set org-wide `run_config.host_isolation: "off"` (disabling the authority mask for **every** role in the org).
- **Concrete Proposed Change:**
  1. Either invoke `detector.checkIdle()` on a lightweight timer in `session-run.ts` (emitting `state-change` back to `idle`) or remove the unused method and document `lead-watch.ts` + `noProgressRoles` as the sole staleness tracker.
  2. Complete the Schannel SID bisection using `scripts/win-mask-schannel-probe.ps1` and narrow any required Windows workaround to per-role or minimal-SID scope rather than org-wide `host_isolation: "off"`.

---

### 7. Documentation drift (`agy` stdin protocol) and `org replay` checkpoint overwrite footgun

- **Severity:** Low
- **Effort:** S
- **Status:** Confirmed (Evidence #4 — from `doc/concepts/org-runtime.md` & commit `dbe8f94bd`)
- **Evidence:**
  - `doc/concepts/org-runtime.md:149`: Still documents `agy -p "<prompt>" --output-format stream-json`, which was replaced in commit `dbe8f94bd` (`packages/@monomind/cli/src/orgrt/antigravity-runner-stream.ts:116-120,145-150`) by `--input-format stream-json --output-format stream-json` with an NDJSON `user` event on stdin (to avoid Linux's 128 KiB `E2BIG` `MAX_ARG_STRLEN` limit).
  - `doc/concepts/org-runtime.md:277-284`: Notes that `org replay` overwrites `runtime.json`'s checkpoint with an empty one — meaning an operator who replays a crashed or idle-stopped release run to inspect what happened destroys the checkpoint needed for `monomind org run --resume`.
- **Concrete Proposed Change:**
  1. Update `doc/concepts/org-runtime.md:149` to reflect `--input-format stream-json` over stdin.
  2. Make `org replay` strictly read-only with respect to `runtime.json` so replaying a run never clobbers a resumable checkpoint.
