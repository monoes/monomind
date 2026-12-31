# Hooks System

> Monomind's hook system intercepts Claude Code lifecycle events, routes tasks, records patterns, runs background workers, and injects context into every conversation. All hooks run as CJS files — no compilation required for the core runtime.

---

## Architecture

```
Claude Code event (JSON via stdin)
          ↓
.claude/helpers/hook-handler.cjs  ← Central dispatcher
  ├── handlers/pick-core.cjs      ← [PICK] decision, route records, adherence
  ├── jev-catalog.cjs, pick-rank.cjs ← Agent/skill index + keyword ranker
  ├── pick-stats.cjs              ← Pick outcomes → bounded ranking prior
  ├── session.cjs                 ← Session state
  ├── memory.cjs                  ← KV store
  ├── utils/telemetry.cjs         ← Budget tracking, hook latency
  ├── utils/monograph.cjs         ← Knowledge graph integration
  └── utils/micro-agents.cjs      ← MicroAgent trigger scanning
          ↓
@monoes/hooks (TypeScript, ESM)  ← Full hook registry + workers
```

All async operations use a 1500ms timeout guard (`runWithTimeout`) to prevent blocking Claude.

**Bridge mechanism — dynamic import, not a copy or symlink.** Each hook event fires a fresh `node` process running `.claude/helpers/hook-handler.cjs`; that process lazily does `await import('@monoes/hooks')` (`_ensureHooksModule()`), falling back to a direct `packages/@monomind/hooks/dist/index.js` import in the dev repo since the bare specifier doesn't resolve from `.claude/helpers`'s location (the session-start metrics refresh imports `dist/workers/*.js` directly). The bare specifier resolves only when `@monoes/hooks` is reachable from the project's `node_modules`; with a global or `npx` install it is not. **If neither import works, the bridge does nothing and prints a warning once per session** (`_warnHooksBridgeUnavailable`) — this is the first thing to check when hooks/workers appear to do nothing. This is separate from the "helper self-heal" mechanism (`session-restore-handler.cjs`), which sha256-hashes bundled vs. local `.claude/helpers/*` files and atomically overwrites drifted ones to keep the npm-bundled helper copy in sync — that mechanism is explicitly skipped inside the monomind dev repo itself and has nothing to do with the `@monoes/hooks` bridge.

---

## Claude Code Events Handled

### `SessionStart` → `session-restore`

Runs these steps in order at the start of every session:

| Step | Operation | Output |
|---|---|---|
| 1 | `session.restore()` (or `session.start()`) | Restores `current.json` |
| 2 | Skill and agent registry refresh | Rebuilds `.claude/helpers/skill-registry.json` and `.monomind/registry.json` when a source is newer |
| 3 | Security scan | Fire-and-forget `@monoes/hooks` security worker, when the package resolves |
| 4 | Helper self-heal | Overwrites drifted `.claude/helpers/*` files with the bundled copies (skipped inside the monomind repo) |
| 5 | `@monoes/hooks` bridge | Fires the `SessionStart` hook event, when the package resolves |
| 6 | Worker metrics refresh | `ddd` always; `map`, `audit`, `consolidate` when their output is missing or older than 6 hours — only when `@monoes/hooks` resolves or inside the monomind repo (see [Background Workers](#background-workers-9)) |
| 7 | Knowledge index | Rebuilds `.monomind/knowledge/chunks.jsonl` from project instruction files → `[KNOWLEDGE_INDEXED]`, `[KNOWLEDGE_PRELOADED]` |
| 8 | Second Brain re-ingest | Detached `doc ingest` when a document is newer than the last ingest (30-minute rate limit) |
| 9 | Monograph god-nodes context | Injected from `utils/monograph.cjs` |
| 10 | Shared instructions | `.agents/shared_instructions.md` → `[SHARED_INSTRUCTIONS]` |
| 11 | Update check | Once per day |
| 12 | Token usage summary | Scan JSONL → `[TOKEN_USAGE]` |
| 13 | Registry and runtimes | `[REGISTRY]` agent count, `[AGENT_RUNTIMES]` installed coding-agent CLIs |
| 14 | Control UI status | Probed only when a daemon PID file exists |

The MicroAgent trigger cache is not built here; `utils/micro-agents.cjs` builds it on first use.

### `UserPromptSubmit` → `route`

Runs for every user message:

1. **Simple command detection** — trivial prompts and slash commands skip routing (the statusline's `last-route.json` still names the command).
2. **System prompts skipped** — task notifications, reminder-only turns, slash-command expansions and local-command output get no pick and no record.
3. **The pick** — the central picker over the agent registry and the skill index (see [Routing](./routing.md#4-delivery-the-pick-line)): a Jev decision-model answer at or above `MONOMIND_JEV_MIN_CONFIDENCE` (0.6), else a keyword agent with a relevance score of at least 2 and a 1.5× lead over the runner-up, and a keyword skill with a score of at least 3 and a 1.25× lead. When confident it prints one line, `[PICK] agent: <name> · skill: <invoke>`, where `<name>` is a spawnable Task `subagent_type`. The line is printed even under `MONOMIND_HOOK_QUIET=1`. Keyword agents and skills both come from the shared catalogs ranked by `pick-rank.cjs`; `router.cjs` no longer takes part.
4. **Route record** — `.monomind/route-outcomes.jsonl` (prompt hash, redacted preview, pick, candidates, method, provider, session id, `shown`), `.monomind/routes/<sessionId>.json` and `.monomind/last-route.json`.
5. **Advisory enrichment** (skipped under `MONOMIND_HOOK_QUIET`) — embedding suggestion, monograph hints, MicroAgent trigger scan and the other banners.

When a Jev decision model is configured (`MONOMIND_JEV_URL`, or `TYPESAFE_API_KEY` + `MONOMIND_JEV_HOSTED=1`), the prompt waits up to `MONOMIND_JEV_HOOK_TIMEOUT_MS` for it (default 1500; larger values are capped at 3000); a slow model therefore delays every prompt by up to that limit, and after a failed or timed-out pick the hook skips Jev for 5 minutes (`.monomind/jev-breaker.json`). Every hook process force-exits after 5 s, which leaves the `route` hook time to record its route after the capped Jev window. The `pre-bash`/`pre-write` security gates always keep 5 s.

### `PreToolUse(Task|Agent)` → `pre-agent`

**Refuses a launch whose `model` is a Claude Fable or GPT Astra model** (stderr block decision, exit code 2): those models are never assigned or routed anywhere in monomind — org roles and cost tiers, `agent exec|test --model`, `agent models`, the MCP agent tools and every Claude org session's own Agent/Task launches are guarded the same way (`src/shared/model-guard.ts`). Otherwise records whether a subagent spawn followed the session's latest `[PICK]`: one line in `.monomind/pick-adherence.jsonl` (recommended agent, the `subagent_type` actually spawned, `followed`), and `agentActuallyUsed` joined onto the route record. The pick log is observation only. SubagentStop logs the agent that ran (`actualAgent`, from the event's `agent_type`) and the pick (`suggestedAgent`) to `routing-feedback.jsonl`; SubagentStop and SessionEnd fold all three logs into `.monomind/pick-stats.json`, the bounded ranking prior described in [Routing](./routing.md#7-outcome-tracking-and-the-learning-loop).

### `SessionStart` skill index

SessionStart rebuilds `.claude/helpers/skill-registry.json` when it is missing or older than any of its sources: `.claude/skills`, `.claude/commands`, `~/.claude/skills`, the Org skill roots or the catalog state. The file is generated per machine (also by `monomind init`, `init upgrade` and `monomind pick`) and is no longer shipped. SessionStart also rebuilds the agent registry, `.monomind/registry.json`, when an agent file is newer, as `monomind` commands do (see [Agents & Skills](./agents-and-skills.md#agents)).

### Hook timeouts

Claude Code reads a hook's `timeout` in seconds. Generated settings used to write milliseconds (`5000` meant about 83 minutes); they now write seconds — for example 12 for the `route` hook, which covers the longest Jev window plus 1.5 s.

### `PreToolUse(Bash)` → `pre-bash`

Safety validation in `handlers/gates-handler.cjs` — guards dangerous patterns (the built-in table, unless `.monomind/guidance/active-gates.json` overrides it):
- **Hard-blocked (exit code 2, `{"decision": "block", "reason": …}` on stderr):** high-risk recursive `rm` targeting `/`, `~`, shell variables, `.git`, or paths outside the project working directory; `DROP DATABASE/TABLE/SCHEMA/INDEX`, `TRUNCATE TABLE`, `DELETE FROM`, `ALTER TABLE … DROP`; `format X:`, `del /s`, `kubectl`/`helm delete --all|namespace`.
- **Interactive Claude Code confirmation (`permissionDecision: "ask"`):** in interactive Claude Code sessions (`MONOMIND_HOOK_HOST=claude`), recoverable commands — plain recursive `rm` inside the project working directory, `git reset --hard`, `git clean -f`, and `git push --force` — prompt for confirmation instead of hard-blocking, while plain `git push --force-with-lease` and `--force-if-includes` are allowed. Headless runs, org roles, `agent exec`, other hosts, and custom `active-gates.json` overrides still hard-block with exit code 2.
- The monofence threat scan blocks a flagged command when that command pipes network content into a shell; other findings are reported as warnings.

It also runs the graph gate (`pre-search` does the same for `Grep`/`Glob`). The gate never blocks. The first source-code grep, rg or find of a session, when the monograph graph is fresh and non-empty and no monograph tool has been called yet, gets a one-time reminder to try `monograph_query`/`monograph_suggest`, delivered as PreToolUse `additionalContext`. Piped greps (`… | grep x`) and searches over dependencies, build output, logs, docs/data files or paths outside the project get no reminder.

### `PostToolUse(Write|Edit|MultiEdit)` → `post-edit`

Records the edited file for compact injection and test lookup, and counts the edit toward a graph rebuild: after 20 edits, and at most once every 5 minutes, it spawns `monograph-freshen.cjs`, which starts a background `monograph build` unless one ran in the last 10 minutes, one is already running, or the project is not a git work tree.

### `SubagentStart` / `SubagentStop`

`SubagentStart` runs `capture-handler.cjs subagent-start` (agent telemetry for the org dashboard) and `monolean-propagate.cjs`. `SubagentStop` runs `hook-handler.cjs post-task` (agent-registration cleanup, the `monoswarm-activity.json` write and the `@monoes/hooks` `PostTask` bridge) and `capture-handler.cjs subagent-stop` (the `routing-feedback.jsonl` line described above and the `pick-stats.json` fold).

Side-effect hooks that neither gate a tool call nor return output to the model (`post-graph-tool`, `monolean-tracker`, `control-start`, `PreCompact` `session-end`, `SubagentStart`/`SubagentStop` capture and `post-task`) are generated with `async: true` so they do not block the turn (`monomind init upgrade` migrates existing entries). `SessionEnd` stays synchronous because Claude Code cancels async hooks still running at teardown.

`init` registers no `TeammateIdle` or `TaskCompleted` hooks; `init upgrade --settings` removes only monomind-owned `.claude/helpers/` entries left under those events from earlier releases and leaves user hooks untouched. `init` registers no `Notification` hook, because the one it used to write only printed a line (#417); its opt-in `Stop` hook is described below.

### `Stop` → `kg-distill`

**Off by default (opt-in).** `init` writes the entry; opt in with `MONOMIND_KG_NUDGE=1` (also `true`, `on`, `yes`) in `.claude/settings.local.json` (only you) or `.claude/settings.json` (everyone who uses the repository), or export it in the shell that starts Claude Code:

```json
{ "env": { "MONOMIND_KG_NUDGE": "1" } }
```

When it is unset or off, or when the environment names an org role or an SDK agent (`MONOMIND_ORG_ROLE`, `MONOMIND_ORG_NAME`, `MONOMIND_SDK_AGENT`, `MONOMIND_AGENT_EXEC`), the hook command exits before starting `node`: the session takes no extra turn and nothing is read or written. `monomind doctor -c kg-nudge` reports the effective state and why.

An existing project gets the entry from `monomind init upgrade --settings`, and `monomind init upgrade` refreshes legacy guard forms (`= true` and default-on `0|false|off|no`) to the current opt-in guard while keeping any explicit opt-in; `init --minimal` does not write it.

Once per session, after a substantive one (3 or more file edits, or 15 or more tool calls, subagent turns not counted), `hook-handler.cjs kg-distill` blocks the stop with a request the model reads: record 2-5 durable facts as nodes and edges with `memory_kg_ingest`, under the origin ref `session-distill:<session id>`. It still asks nothing when the session already called `memory_kg_ingest`, in plan mode, or in an org role, an `agent exec` child, an SDK/headless (`claude -p`) run or CI (`CI` set). The request is a fixed text of about 700 characters and costs the session one extra model turn. It cannot repeat: the forced turn ends in a Stop event with `stop_hook_active`, which the hook ignores, and a marker file per session is written before the request.

The answer is stored as [unverified session notes](memory.md#session-notes-unverified), not as project knowledge.

### Claude Code Agent Teams are opt-in

`monomind init` and `init upgrade` do not write `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` or the `monomind.agentTeams` settings block. Nothing in Monomind reads either, and teammate messages wake the parent context, which adds token cost. Pass `monomind init --agent-teams` to write them. An existing flag or block is left as it is, and `monomind doctor` reports it. To remove one an earlier `init` wrote, run `monomind init upgrade --settings`: it removes the flag and the block only when the block carries Monomind's own marker (`coordination.sharedMemoryNamespace: agent-teams`), keeps a `settings.json.bak-agent-teams` backup, and leaves a flag you set yourself.

### Duplicate hooks

Hooks are identified by event, matcher and helper script plus argument, not by the exact command string. `monomind init --force` retires an older command form of a hook it regenerates, and `doctor` flags the same helper and argument registered twice (in one settings file or in two), since each registration runs.

### `SessionEnd` → `session-end`

1. Writes the session's `routing-feedback.jsonl` line and joins its outcome onto the route
2. `session.end()` — archives `current.json` → `session-{id}.json`

---

## Internal Hook Events (20)

> **These are a different mechanism from the CLI Subcommands below.** Hook *events* are typed `HookEvent` enum members processed by the `HookRegistry`/`HookExecutor` in `@monoes/hooks` (pre-edit, post-edit, session-start, etc.). The `hooks` CLI *subcommands* documented further down (`route`, `explain`, `pretrain`, `intelligence`, `transfer`, `worker`, ...) are separate CLI entry points implemented in `packages/@monomind/cli/src/commands/hooks-*.ts` and `neural-core.ts` — none of them are `HookEvent` enum members. Docs and prompts should not conflate the two.

Defined in `packages/@monomind/hooks/src/types.ts`. Nothing in monomind calls `registerHook`. The only handlers the default `HookExecutor` registers are monofence-ai's security hooks (`registerSecurityHooks`: `pre-task`, `pre-command`); the other events below, `PatternLearned` included, have no handlers, so the helpers' `executeHooks` bridge calls for them do nothing:

| Event | Internal name | Description |
|---|---|---|
| `PreToolUse` | `pre-tool-use` | Before any tool executes |
| `PostToolUse` | `post-tool-use` | After any tool executes |
| `PreEdit` | `pre-edit` | Before file write/modify/delete |
| `PostEdit` | `post-edit` | After file write/modify/delete |
| `PreRead` | `pre-read` | Before file read |
| `PostRead` | `post-read` | After file read |
| `PreCommand` | `pre-command` | Before bash command |
| `PostCommand` | `post-command` | After bash command |
| `PreTask` | `pre-task` | Before task registration |
| `PostTask` | `post-task` | After task completion |
| `TaskProgress` | `task-progress` | During task execution |
| `SessionStart` | `session-start` | Session begins |
| `SessionEnd` | `session-end` | Session ends |
| `SessionRestore` | `session-restore` | Previous session restored |
| `AgentSpawn` | `agent-spawn` | Agent created |
| `AgentTerminate` | `agent-terminate` | Agent destroyed |
| `PreRoute` | `pre-route` | Before routing decision |
| `PostRoute` | `post-route` | After routing decision |
| `PatternLearned` | `pattern-learned` | New pattern stored |
| `PatternConsolidated` | `pattern-consolidated` | Patterns deduplicated |

### Hook Priority Levels

| Priority | Value | Use |
|---|---|---|
| Critical | 1000 | Security, validation — runs first |
| High | 100 | Pre-processing, preparation |
| Normal | 50 | Standard hooks |
| Low | 10 | Logging, metrics |
| Background | 1 | Async operations — runs last |

---

## Background Workers (<!-- doc-count:workers -->9<!-- /doc-count:workers -->)

There is no separate background daemon. All <!-- doc-count:workers -->9<!-- /doc-count:workers --> workers (`health`, `ddd`, `security`, `cache`, `map`, `audit`, `consolidate`, `progress`, `reflexion`) live in `@monoes/hooks` (`WorkerManager`) as entries in the static `WORKER_CONFIGS` map, run in-process, and are all `enabled: false`: no worker runs on a timer, and the intervals below are nominal. A worker runs when `monomind hooks worker run <name>` asks for it, and `monomind init` seeds `map` and `audit` once. The SessionStart hook also refreshes `ddd` every session and `map`, `audit` and `consolidate` when their output file under `.monomind/metrics/` is missing or older than 6 hours, and fires a security scan, but only when `@monoes/hooks` resolves from the project (a local install) or inside the monomind repo; with a global or `npx` install no worker runs at session start. `doctor` reports worker-metrics freshness.

The `consolidate` worker ingests its digest under one fixed origin, so a node that stays a candidate no longer gains a claim on every later day (#909).

| Worker | Nominal interval | Priority | Purpose |
|---|---|---|---|
| `health` | 5 min | High | Monitor disk, memory, CPU, processes |
| `security` | 30 min | High | Scan for secrets, vulnerabilities, CVEs |
| `audit` | 6 hours | High | Security audit → `.monomind/metrics/security-audit.json` |
| `map` | 6 hours | Normal | Codebase mapping → `.monomind/metrics/codebase-map.json` |
| `progress` | 6 hours | Normal | Implementation metrics → `.monomind/metrics/progress.json` |
| `ddd` | 10 min | Low | Track DDD domain implementation progress |
| `consolidate` | 6 hours | Low | Knowledge-graph description digest → `.monomind/metrics/consolidation.json`; stores no memory entries |
| `cache` | 1 hour | Background | Clean temp files, old logs, stale cache |
| `reflexion` | 1 hour | Normal | Turns failed routed tasks in `route-outcomes.jsonl` into templated notes with keywords in `.monomind/reflexion-store.json`, for keyword lookup later (disabled by default) |

```bash
monomind hooks worker list        # list all workers and status
monomind hooks worker run <name>  # run a worker on demand
```

---

## CLI Subcommands (<!-- doc-count:hooks-subcommands -->28<!-- /doc-count:hooks-subcommands -->)

> These are `monomind hooks <subcommand>` CLI entry points (`packages/@monomind/cli/src/commands/hooks.ts`, the `subcommands` array) — a different mechanism from the "Internal Hook Events" above. None of the names below are `HookEvent` enum members.

### Lifecycle hooks (8)
```bash
monomind hooks pre-edit      # Context and suggestions before editing
monomind hooks post-edit     # Record edit outcome in the local pattern log
monomind hooks pre-command   # Before bash command
monomind hooks post-command  # After bash command
monomind hooks pre-task      # Register task start, get model routing
monomind hooks post-task     # Record task completion
monomind hooks session-end   # End session, persist state
monomind hooks session-restore  # Restore previous session
```

### Intelligence & routing (6)
```bash
monomind hooks route           # Route a task to optimal agent
monomind hooks explain         # Explain routing decision
monomind hooks pretrain        # Scan the repository (file types, import lines) into the memory store and local pattern log (no model is trained)
monomind hooks metrics         # Show hook execution metrics
monomind hooks transfer        # Transfer patterns (local file copy between project checkouts)
monomind hooks list            # List all registered hooks
```

### Workers & output (4)
```bash
monomind hooks intelligence    # JS pattern store, not a trained model: logs edit/outcome/trajectory records to local files and lists, searches, exports and imports them — nests the former `neural` subcommands (train, status, patterns, predict, optimize, export, import)
monomind hooks notify          # Send notification
monomind hooks worker          # Worker management: `worker list`, `worker run <name>`
monomind hooks statusline      # Generate statusline output
```

### Coverage-aware routing (3)
```bash
monomind hooks coverage-route   # Coverage-guided routing
monomind hooks coverage-suggest # Suggest coverage improvements
monomind hooks coverage-gaps    # Show coverage gaps
```

### Model routing (3)
Keyword complexity heuristic: `model-route` returns a complexity score and the chosen tier, with no confidence value.
```bash
monomind hooks model-route     # Model tier routing for a task
monomind hooks model-outcome   # Record model routing outcome
monomind hooks model-stats     # Show model performance stats
```

### Backward-compatible aliases (4) — deprecated, kept for v2 compatibility
```bash
monomind hooks route-task      # Deprecated alias for `route`
monomind hooks session-start   # Deprecated alias for `session-restore`
monomind hooks pre-bash        # Alias for `pre-command` (Bash-specific matcher)
monomind hooks post-bash       # Alias for `post-command` (Bash-specific matcher)
```

There is no `monomind hooks progress` or `monomind hooks token-optimize` subcommand — both were removed from this doc as unverified against source (`hooks.ts`'s subcommand array has no such entries). Implementation progress is tracked by the `progress` background worker (see below), not a CLI subcommand.

---

### Example MCP Tool Call Payloads

```json
// Risk Gate Check: hooks_pre-command
{
  "name": "hooks_pre-command",
  "arguments": {
    "command": "sudo rm -rf /tmp/cache"
  }
}

// Task Lifecycle Initiation: hooks_pre-task
{
  "name": "hooks_pre-task",
  "arguments": {
    "taskId": "task-102",
    "description": "Refactor memory subsystem schema migration",
    "filePath": "packages/@monomind/cli/src/memory/memory-schema.ts"
  }
}
```

## MCP Tools (hooks)

Monomind exposes 8 primary lifecycle & routing MCP tools registered in `packages/@monomind/cli/src/mcp-tools/hooks-tools.ts` and implemented across `hooks-edit-command.ts`, `hooks-route.ts`, `hooks-task.ts` (re-exported by `hooks-routing.ts`), `hooks-embedding.ts`, and `hooks-intelligence.ts`:

| MCP Tool | Implementation | Purpose & Key Payloads |
|---|---|---|
| `hooks_route` | [`hooks-route.ts → hooksRoute`](packages/@monomind/cli/src/mcp-tools/hooks-route.ts#hooksRoute) | **Task Agent Routing**: Routes a task to the best registry agent through the central picker ([`agent-pick.ts → pickAgents`](packages/@monomind/cli/src/routing/agent-pick.ts#pickAgents), the same ranking as the `pick` tool and `monomind pick`); `primaryAgent.type` is a spawnable Task `subagent_type`. <br>• *Input*: `{ task, context?, topK? }` <br>• *Output*: `{ routeId, task, routing, primaryAgent, alternativeAgents, estimatedMetrics, swarmRecommendation }` (`swarmRecommendation` is a leftover hint from the removed monoswarm; nothing reads it) |
| `hooks_pre-edit` | [`hooks-edit-command.ts → hooksPreEdit`](packages/@monomind/cli/src/mcp-tools/hooks-edit-command.ts#hooksPreEdit) | **Pre-Edit Safety & Context**: Retrieves file context, type, related files, and agent suggestions prior to editing. <br>• *Input*: `{ filePath, operation?, context? }` <br>• *Output*: `{ filePath, operation, context: { fileExists, fileType, suggestedAgents, risks }, recommendations }` (`fileExists` is checked against the project directory) |
| `hooks_post-edit` | [`hooks-edit-command.ts → hooksPostEdit`](packages/@monomind/cli/src/mcp-tools/hooks-edit-command.ts#hooksPostEdit) | **Edit Outcome Feedback**: Records editing outcome to memory store/feedback loop. <br>• *Input*: `{ filePath, success?, agent? }` <br>• *Output*: `{ recorded, filePath, success, timestamp, feedback }` (`recorded` is true only when the feedback write succeeded) |
| `hooks_pre-command` | [`hooks-edit-command.ts → hooksPreCommand`](packages/@monomind/cli/src/mcp-tools/hooks-edit-command.ts#hooksPreCommand) | **Command Risk Assessment**: Assesses shell command execution risk and safety enforcement gates. <br>• *Input*: `{ command }` <br>• *Output*: `{ command, riskLevel, risks, recommendations, safeAlternatives, shouldProceed }` |
| `hooks_post-command` | [`hooks-edit-command.ts → hooksPostCommand`](packages/@monomind/cli/src/mcp-tools/hooks-edit-command.ts#hooksPostCommand) | **Command Execution Persistence**: Records command exit code to time-windowed outcome store (`recordCommand`) and persistent memory store. `success: false` records a failure even with exit code 0; a non-zero exit code is always a failure. <br>• *Input*: `{ command, exitCode?, success? }` <br>• *Output*: `{ recorded, command, exitCode, success, timestamp, _storedIn }` |
| `hooks_pre-task` | [`hooks-task.ts → hooksPreTask`](packages/@monomind/cli/src/mcp-tools/hooks-task.ts#hooksPreTask) | **Task Initiation & Heuristics**: Records task start, suggests agents through the central picker (as `hooks_route` does), computes complexity, retrieves ERL (Experience Replay Learning) heuristics and TextGrad warning gradients from vector store. <br>• *Input*: `{ taskId, description, filePath? }` <br>• *Output*: `{ taskId, description, suggestedAgents, complexity, estimatedDuration, risks, recommendations, modelRouting, plan, timestamp }` |
| `hooks_post-task` | [`hooks-task.ts → hooksPostTask`](packages/@monomind/cli/src/mcp-tools/hooks-task.ts#hooksPostTask) | **Task Completion & Learning**: Records task completion, derives success from recent command exit codes if non-explicit (`deriveRecentSuccess`), updates feedback (`bridgeRecordFeedback`), joins outcome back to prior `routeId`, stores ERL heuristics & TextGrad critiques, and computes Multi-Agent Reflection (MAR) status. <br>• *Input*: `{ taskId, success?, agent?, quality?, task?, storeDecisions?, routeId? }` <br>• *Output*: `{ taskId, success, outcomeKnown, successSource, duration, learningUpdates: { controller, outcomePersisted }, quality, feedback, marReflection, timestamp }` |
| `hooks_explain` | [`hooks-route.ts → hooksExplain`](packages/@monomind/cli/src/mcp-tools/hooks-route.ts#hooksExplain) | **Routing Transparency**: Explains the central picker's decision (the one `hooks_route` makes) — ranking method, top agent, alternatives, historical success rates (read from `.monomind/routing-outcomes.json`), and decision factors. <br>• *Input*: `{ task, agent?, verbose? }` <br>• *Output*: `{ task, explanation, factors, patterns, decision }` |

---

## Command Risk Assessment & Enforcement Gates

Command safety gating is evaluated dynamically via `assessCommandRisk`, defined in `packages/@monomind/cli/src/mcp-tools/hooks-embedding-agents.ts` and re-exported from `hooks-embedding.ts`. Each segment of a compound command is checked on its own, and the highest level wins:

### Risk Severity Levels & Rules
- **Fork bomb**, and the critical segment patterns: Risk Level `0.95`
- **`rm -rf` / `rm -r`**: Risk Level `0.9` — Warning: *"Recursive deletion detected - verify target path"*
- **Other destructive commands the Bash gate blocks**: Risk Level `0.9`
- **Content piped into a shell** (`curl ... | sh`, `wget ... | bash`): Risk Level `0.9` — Warning: *"Piping content into a shell"*
- **`sudo`**: Risk Level `0.7` — Warning: *"Elevated privileges requested"*
- **`> /` or `>> /`** (not `/dev/null`): Risk Level `0.6` — Warning: *"Writing to system path"*
- **`chmod` / `chown`**: Risk Level `0.5` — Warning: *"Permission modification"*
- Anything else starts at `0`. There are no per-command low-risk overrides.

`hooks_pre-command` reports `riskLevel` as `critical` at `0.8` or above, `high` at `0.6`, `medium` at `0.3`, else `low`.

### Execution Gate Condition
In `hooks_pre-command` ([`hooks-edit-command.ts → hooksPreCommand`](packages/@monomind/cli/src/mcp-tools/hooks-edit-command.ts#hooksPreCommand)), the evaluation flag `shouldProceed` is calculated deterministically as:
$$\text{shouldProceed} = (\text{assessment.level} < 0.7)$$
Commands with a risk level of `0.7` or higher (`sudo`, `curl | sh`, `rm -rf`) are flagged for confirmation or blocked.

---

## Configuration & Persistent Outcome Stores

- **Status Line Integration**: Claude Code runs `.claude/helpers/statusline.cjs` (the `statusLine` entry in `.claude/settings.json`); see [Statusline](./statusline.md).
- **Persistent Routing Outcome Store**: Task and routing outcomes are persisted under `.monomind/routing-outcomes.json` ([`hooks-embedding-routing.ts → getRoutingOutcomesPath`](packages/@monomind/cli/src/mcp-tools/hooks-embedding-routing.ts#getRoutingOutcomesPath)) and appended to `.monomind/route-outcomes.jsonl`.
- **Memory Store**: Standard JSON memory fallback state is stored at `.monomind/memory/store.json`.

---

## Environment Variables

Confirmed read by hooks/helpers source:

| Variable | Effect |
|---|---|
| `MONOMIND_CONTROL_NO_SPAWN` | Disables spawning the control-plane process |
| `MONOMIND_CONTROL_PORT` | Overrides the control-plane port |
| `MONOMIND_DASHBOARD_AUTOSTART` | The `SessionStart` hook `control-start.cjs` starts the dashboard only when this is `1` or `.monomind/dashboard.json` has `{"autostart": true}` (written by `monomind init --dashboard`). `0` turns it off for a project that opted in. A running server is left alone |
| `MONOMIND_DEBUG` | Verbose hook/helper debug logging |
| `MONOMIND_CODER_MAX_AGENTS` | Cap on `Agent` launches in a coder-mode turn (default 40, `0` lifts it); see [Coder Mode Security](./coder-mode-security.md#210-model-and-effort-pinning-delegation-caps-and-what-the-result-reports-rev-30-issue-655) |
| `MONOMIND_CODER_MAX_REVIEW_AGENTS` | Cap on review-described `Agent` launches in a coder-mode turn (default 12, `0` lifts it) |
| `MONOMIND_JEV_HOOK_TIMEOUT_MS` | How long the `route` hook waits for the Jev decision model, in ms (default 1500; values above 3000 are capped at 3000, values below 100 fall back to the default) |
| `MONOMIND_FORWARD_PROMPTS` | `true` lets the event logger (`event-logger.cjs`) send each user prompt (redacted, capped) to the project's verified dashboard. Any other value, or none, keeps prompts in the local event log only; notification and subagent events are sent either way |
| `MONOMIND_KG_NUDGE` | `1` (or `true`, `on`, `yes`) opts in to the [`Stop` hook's session distil request](#stop--kg-distill), which is off by default and writes unverified session notes apart from the knowledge graph |
| `MONOMIND_GRAPH_GATE` | Set to `off` to disable the monograph gate's one-time reminder (`.claude/helpers/utils/monograph.cjs`) |
| `MONOMIND_MONOFENCE_GATE` | Set to `off` to disable the monofence threat-scan gate (`.claude/helpers/handlers/gates-handler.cjs`) |
| `MONOMIND_MEMORY_PRESSURE_THRESHOLD` | Overrides the free-memory ratio below which `control-start.cjs`'s `SessionStart` hook skips spawning the control plane (default `0.10`, i.e. 10% free; set to `0` to disable the guard entirely). Invalid or negative values fall back to the default |
| `MONOMIND_MESH_STOP_WAKEUP` | Checked by `mesh-inbox.cjs` (`0`/`false`/`off` disables Stop-hook mesh inbox wakeup; also disabled when `CI` is set), though the Stop hook itself is currently unwired in `.claude/settings.json` |
| `MONOMIND_OTLP_ENDPOINT` | Opt-in OTLP HTTP endpoint for OpenTelemetry GenAI tracing across hooks, MCP, and OrgBus (zero overhead when unset; optional `MONOMIND_OTLP_HEADERS`, `MONOMIND_OTEL_CAPTURE_CONTENT`, `OTEL_SERVICE_NAME`) |

`MONOMIND_LOG_LEVEL` (referenced elsewhere, e.g. `CLAUDE.local.md`) is **not** consumed by this hooks/helpers subsystem's source. Its only reader is `bin/cli.js`, where `MONOMIND_LOG_LEVEL=debug` adds MCP startup detail.

---

## Token Cost Settings check

`monomind doctor` (or `monomind doctor -c cost-settings`) has a read-only **Token Cost Settings** check. It reads `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json` and the process environment, and warns about settings that multiply token use:

- `CLAUDE_CODE_EFFORT_LEVEL`, which outranks every `/effort` and `effortLevel` choice
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` above 400,000, which lets context grow that far before compaction
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` above 64,000
- `ENABLE_TOOL_SEARCH=false`, which loads every MCP tool schema into each request
- the same hook helper and argument registered twice

It also notes a leftover `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` or `monomind.agentTeams` block. It names the file and key and never edits your settings. The Claude settings keys are Claude Code's, not Monomind's.

---

## Settings Configuration

`monomind init` writes the hooks into `.claude/settings.json`. Each command resolves the project directory itself (it checks `$CLAUDE_PROJECT_DIR`, falls back to `$PWD` and walks up to the nearest `.claude/helpers`), and `timeout` is in seconds. An abridged example:

```json
{
  "hooks": {
    "SessionStart": [
      {"hooks": [
        {"type": "command", "command": "sh -c '… exec node \"$p/.claude/helpers/hook-handler.cjs\" session-restore'", "timeout": 15}
      ]}
    ],
    "UserPromptSubmit": [
      {"hooks": [
        {"type": "command", "command": "sh -c '… exec node \"$p/.claude/helpers/hook-handler.cjs\" route'", "timeout": 12}
      ]}
    ],
    "PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "… hook-handler.cjs pre-bash", "timeout": 5}]},
      {"matcher": "Write|Edit|MultiEdit|NotebookEdit", "hooks": [{"type": "command", "command": "… hook-handler.cjs pre-write", "timeout": 5}]},
      {"matcher": "Task|Agent", "hooks": [{"type": "command", "command": "… hook-handler.cjs pre-agent", "timeout": 3}]},
      {"matcher": "Grep|Glob", "hooks": [{"type": "command", "command": "… hook-handler.cjs pre-search", "timeout": 4}]}
    ],
    "PostToolUse": [
      {"matcher": "Write|Edit|MultiEdit", "hooks": [{"type": "command", "command": "… hook-handler.cjs post-edit", "timeout": 10}]}
    ],
    "SubagentStop": [
      {"hooks": [{"type": "command", "command": "… hook-handler.cjs post-task", "timeout": 5}]}
    ],
    "SessionEnd": [
      {"hooks": [{"type": "command", "command": "… hook-handler.cjs session-end", "timeout": 10}]}
    ],
    "Stop": [
      {"hooks": [{"type": "command", "command": "… case \"$MONOMIND_KG_NUDGE\" in 1|[tT][rR][uU][eE]|[oO][nN]|[yY][eE][sS]) ;; *) exit 0;; esac; … hook-handler.cjs kg-distill", "timeout": 5}]}
    ]
  }
}
```

The real file also registers `PostToolUse` hooks for `Bash` (`post-bash`, which `hook-handler.cjs` has no handler for: it only prints `[OK] Hook: post-bash`) and the Monograph tools (`post-graph-tool`), the `SessionStart` helpers `monograph-freshen.cjs`, `control-start.cjs`, `monolean-activate.cjs` and `mesh-title.cjs`, `UserPromptSubmit`'s `monolean-tracker.cjs` and `mesh-inbox.cjs`, `PreCompact` (`compact-manual` and `compact-auto`) and `SubagentStart`. Run `monomind doctor` to check the result.


---

## Hooks and workers at a glance (moved from the README)

Monomind wires `.claude/helpers/hook-handler.cjs` and a few helper scripts into Claude Code across edit, task, command, and session lifecycle events — logging edits and outcomes to local pattern files and picking agents. The 28 `monomind hooks` CLI subcommands are separate entry points you run yourself; none of them is wired into `settings.json`.

```mermaid
flowchart LR
    CE["Claude Code\nEvent"] --> H["Hook Router"]
    H --> P["pre-bash\npre-write\npre-agent\npre-search"]
    H --> SS["session-restore\nsession-end\npost-task"]
    H --> I["route\npost-edit\nlog outcomes"]

    I --> DB[("patterns.json\nmemory store")]
    DB -->|next session| CE
```

**9 on-demand workers**, run with `monomind hooks worker run <name>`: `health` · `ddd` · `security` · `cache` · `progress` · `map` · `audit` · `consolidate` · `reflexion`. Session start refreshes `ddd`, `map`, `audit` and `consolidate` only when `@monoes/hooks` resolves from the project (see [Background Workers](#background-workers-9)).
