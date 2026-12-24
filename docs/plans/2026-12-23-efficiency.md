# Monomind Token Efficiency Plan (2026-12-23)

- **Scope:** Full token accounting of what Monomind adds to interactive coding sessions (default vs `--all-packs`) and autonomous org runs (`release` org 2026-12-19 & 2026-12-20). Research only; builds on `doc/reports/graph-agent-eval-2026-12.md` and `docs/plans/2026-12-16-context-engineering-plan.md`.
- **Method:** Scratch projects initialized via `/Volumes/external/projects/monoes/monomind/packages/@monomind/cli/bin/cli.js` under an isolated temp `HOME` + `XDG_*` dirs; MCP wire payloads via stdio JSON-RPC; hook outputs and tool results measured against scratch and main checkout (read-only); org tokens parsed from `.monomind/orgs/release/{history.jsonl,run-*/context.jsonl,bus.jsonl}`. All token counts from file/JSON sizes are **`bytes / 4` estimates** (`Math.ceil(bytes / 4)`); org `context.jsonl` / `history.jsonl` counts are exact API usage tokens.
- **Already implemented on `main` (verified, not re-proposed):** `monomind context report` (`packages/@monomind/cli/src/commands/context.ts:1`), 16-tool `lean` default MCP roster (`mcp-client-roster.ts:46-66`), `tools: { listChanged: false }` + `annotations` + `outputSchema` + `--toolsets` (`mcp-stdio-handler.ts:183-220`), `async: true` on 7 telemetry hooks (`settings-generator-hooks.ts:169-310`), trimmed `PreCompact` (53 tok) and `CLAUDE.md` (377 tok, 31 lines).

---

## 1. Ranked Cuts (Value / Effort)

| Rank | Cut | Target | Prefix / Fresh | Est. Savings | Effort | Evidence |
|---:|---|---|---|---|---|---|
| 1 | Strip noise from `UserPromptSubmit:route` (drop `[SECOND BRAIN] skipped`, `[BUDGET_BREACHED]`/`[COST]`, gate `[MONOGRAPH] Top files` off) | Interactive | **Fresh / prompt** | **160–210 tok/prompt** (1.6k–2.1k / 10p; ~80% of fresh hook tokens) | S | `MEASURED` |
| 2 | Strip `SessionStart:session-restore` noise (drop `[SHARED_INSTRUCTIONS]` dup of `CLAUDE.md`, `[MONOGRAPH_ACTIVE]` grep mandate, `[INFO]`/`[REGISTRY]`/`[KNOWLEDGE_PRELOADED]`) | Interactive | Cached prefix | **~480 tok/session** (~80% of `session-restore`) | S | `MEASURED` |
| 3 | Deduplicate multi-platform `AGENTS.md` (currently writes 5 overlapping blocks for Codex/OpenCode/Kimi) | Codex / OpenCode / Kimi | Cached prefix | **~1,067 tok/session** (1,467 → ~400 tok) | S | `MEASURED` |
| 4 | Trim default MCP roster from 16 → 8 read/core tools (move write/admin/org tools + dead `monomind_tool_search` to `--toolsets`/CLI) | Non-deferred hosts (Codex, OpenCode, Kimi, Claude `ToolSearch=off`) | Cached prefix | **~1,400–1,700 tok** model schema (~1,900 wire) | S–M | `MEASURED` / `READ` |
| 5 | Cap/unpin org skills & inline `responsibilities` (`roleSkillGuidance` + `instructions_file` uncapped); move to `org_skill_load` | Org runs | Cached prefix × all calls | **~1.5k–4.5k tok/role** (~25–55% of monomind org prefix) | S–M | `MEASURED` / `READ` |
| 6 | Default sequential multi-task roles (`publisher`, `builder`, QA) to `session_scope: "role"` (or shared warm prefix) instead of `task` | Org runs | **Fresh cold `cache_creation`** | **~200k–300k cold `cache_creation` tok/run** (30–40% of cache writes) | M | `MEASURED` |
| 7 | Cap core-pack listings (26 skills / 20 cmds / 20 agents → ≤15 focused items) & warn in `init` before `--all-packs` (10.2k–12.5k tok) | Interactive | Cached prefix | **~800–1,200 tok** (default); up to **7.6k tok** vs `--all-packs` | M | `MEASURED` |
| 8 | Fix `context report` blind spots (copy `.monomind/monograph.db` read-only or report real `route`/`PreToolUse` sizes; show wire vs model schema) | Measurement | — | Accurate CI token budget gate | S | `READ` |

---

## 2. Verdict: Is 20% Fewer Added Tokens Reachable?

| Target | Named Metric | Baseline (`MEASURED`) | 20% Goal | Reachable? |
|---|---|---|---|---|
| **Interactive session (default, Claude, 10 prompts, real repo)** | Monomind-added tokens (`instructions + listings + MCP + hooks`, `bytes/4`) | **~8,440–8,900 tok** eager MCP (~6,115 empty scratch; ~5,900 w/ `ToolSearch` deferred) | ≤ 6,750 eager / ≤ 4,720 deferred | **YES (35–48% reachable)** via Cuts #1–#4 |
| **Interactive session (`--all-packs`, Claude, 10 prompts)** | Same | **~16,090–16,550 tok** (13,767 empty scratch) | ≤ 12,870 | **YES (>50% reachable)** via Cuts #1–#4 + #7 |
| **Org run — Monomind-added prefix & cold writes** | Monomind prompt/skill prefix (`2.8k–6.8k/role`) + task-scope cold `cache_creation` (`322k–481k`) | `qjoz` (12-19): ~1.8M prefix reads + 481k cold writes; `vtdc` (12-20): ~1.0M + 322k | -20% monomind-added | **YES (30–50% reachable)** via Cuts #5–#6 |
| **Org run — TOTAL billed tokens** | Exact API `totalTokens` (`history.jsonl`) | `qjoz`: **23.62M tok ($8.22)**; `vtdc`: **11.42M tok ($4.28)** (95–96% `cache_read`) | ≤ 18.9M / ≤ 9.1M | **NO from prefix trims alone (~6–10% max).** Requires cutting turn count (e.g. `release-captain`'s 97 calls) & tool-result bloat (`70k` in `vtdc`), which needs live paid A/B runs (not measurable offline). |

---

## 3. Per-Session Token Budget (Default vs `--all-packs`)

`MEASURED` via `monomind init --yes --no-graph --no-watch --no-install` + `monomind context report --project-only --run-hooks --items --json` and direct `mcp start` JSON-RPC (`bytes / 4` estimate):

| Source | Default (Claude) | `--all-packs` (Claude) | Default (Codex / OpenCode / Kimi) | Cache Class | Notes (`MEASURED` / `READ`) |
|---|---:|---:|---:|---|---|
| Instruction file (`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`) | 377 | 377 | 1,467 / 1,702 / 1,467 | Cached prefix | `CLAUDE.md` is 31 lines (1,506 B). Multi-platform `AGENTS.md` duplicates 5 blocks (5,868 B). `GEMINI.md` is 116 tok default, 744 tok all-packs (+`.gemini/rules/monomind.md`). |
| Skill / cmd / agent listings | 2,511 | **10,164** | 1,083 / 2,545 / 2,814 | Cached prefix | Default Claude: 26 skills (1,083), 20 cmds (666), 20 agents (762). All-packs: 87 skills (3,891), 93 cmds (3,082), 83 agents (3,191). Kimi all-packs hits **12,521 tok** (160 skills). |
| MCP `tools/list` (default/lean = 16 tools) | 2,985 model (4,550 wire) | 2,985 model (4,550 wire) | 2,985 model | Cached prefix (76 tok if deferred) | Wire: `desc` 623 + `inputSchema` 2,131 + `outputSchema` 1,006 + `annotations` 359. `core` (23): 4,007 model / 5,807 wire. `full` (205): **22,934 model / 30,728 wire**. |
| `SessionStart` hooks (4 sync hooks) | 239 scratch / **594 real** | 238 scratch / 594 real | 0 (no hooks) | Cached prefix (unstable!) | `session-restore` on main: 2,377 B (594 tok) incl. live node/edge counts + full 1,465 B `.agents/shared_instructions.md`. `monolean-activate`: 4–178 tok. `mesh-title`: 26 tok JSON. `monograph-freshen`: 28 tok. |
| **Session-Start Subtotal (eager MCP)** | **6,112–6,467** | **13,764–14,120** | **5,535 / 7,235 / 7,269** | Cached prefix | With Claude Code `ToolSearch` deferring MCP schemas: subtract ~2,900 tok (**~3,200–3,560** default). |
| `UserPromptSubmit:route` (every prompt) | 65 scratch / **176–222 real** | 176–222 real | 0 | **Fresh / prompt** | `route` emits `[PICK]` (7), `[SECOND BRAIN] skipped` (42–65), `[BUDGET_BREACHED]`+`[COST]` (45), `[MONOGRAPH] Top files` (80–120). `mesh-inbox`: 0 when empty. |
| `PreToolUse` (`pre-search`, `pre-bash` grep) | ~41–43 / hit | ~41–43 / hit | 0 | **Fresh / tool** | Wrapped in `additionalContext` JSON (`hook-handler.cjs`). `pre-write`, `pre-agent`, `post-edit`, `monolean-propagate`, `kg-distill`: **0 B** on normal calls. |
| `PreCompact` (`compact-auto`/`manual`) | 53 / compact | 53 / compact | 0 | Fresh / compact | Clean 209 B preservation checklist (`MEASURED`). |

### MCP Tool Result Sizes (`MEASURED` on main checkout, `bytes / 4`)

| Tool | Text Result | `structuredContent` | Notes |
|---|---:|---:|---|
| `monograph_query` (`buildRolePrompt` / `handleMCPMessage`) | 387–514 tok | 0 | Compact, bounded. |
| `monograph_brief` (task query) | 201–398 tok | 308–445 tok | Smallest high-signal graph tool. |
| `monograph_impact` (`handleMCPMessage` / `buildRolePrompt`) | **978–1,460 tok** | **1,233–3,451 tok** | Large for hub functions; `structuredContent` duplicates `text` on wire. |
| `monograph_context` (`handleMCPMessage`) | **1,374 tok** | 0 | Includes source snippet + edges. |
| `knowledge_search` (0 hits) | 172 tok | 172 tok | Metadata envelope alone is 172 tok even on 0 hits. |
| `pick` (`debug failing unit test...`) | **1,261 tok** | 1,040 tok | Verbose pretty-printed JSON (`JSON.stringify(..., null, 2)`). |
| `org_skill_show` (`release-captain-ops`) | **1,184 tok** | 0 | 9 `.monomind/org-skills/*/SKILL.md` total **12,611 tok** (median 1,172; max `release-preflight-setup` 2,627, `monomind-dev-rules` 2,531, `release-publish` 2,029). |

---

## 4. Org-Role Prompts & Real Release Run Audit (`2026-12-19` & `2026-12-20`)

`MEASURED` from `/Volumes/external/projects/monoes/monomind/.monomind/orgs/release/{history.jsonl,run-20261219115352-qjoz/context.jsonl,run-20261220212713-vtdc/context.jsonl}`:

| Run | Duration | LLM Calls | Sessions | Total Tokens | `cache_read` | `cache_creation` (1st-Call Cold) | Output | Cost |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `12-19 wure` (aborted/short) | 2m | 29 | 3 | 0.93M | 823k (88%) | 91k (10%) | ~1k | $0.56 |
| `12-19 qjoz` (full release) | 250m | 492 | **23** | **23.62M** | **22.36M (96%)** | **962k (4%; 481k = 50% cold)** | 26.3k (0.1%) | **$8.22** |
| `12-20 vtdc` (full release) | 80m | 290 | **22** | **11.42M** | **10.69M (95%)** | **586k (5%; 322k = 54% cold)** | 16.0k (0.1%) | **$4.28** |

**Top roles in `qjoz` / `vtdc` (`MEASURED`):** `release-captain` (7.09M tok / $1.28 / 97 calls; 2.45M / $0.69 / 45 calls), `builder` (5.60M / $2.01 / 112 calls / 6 sess; 2.12M / $0.93 / 58 calls / 5 sess), `publisher` (4.73M / $1.94 / 138 calls / 8 sess; 3.25M / $1.12 / 96 calls / 5 sess), `release-auditor` (1.62M / $0.83; 0.90M / $0.46).

**Where org tokens actually go (`MEASURED` + `READ`):**
1. **`session_scope: "task"` cold-start tax:** `release.json` sets `session_scope: "task"`, spawning 22–23 fresh Claude sessions per release (e.g. `publisher` 5–8 sessions, `builder` 5–6, QA 3 each). Every fresh session pays **17.9k–34.1k** `cache_creation` on `call_index=0` (Claude base ~9.8k shared + 18k–24k project/role prefix). Cold starts alone burned **481k (`qjoz`) / 322k (`vtdc`) `cache_creation` tokens** — **50–54% of all cache writes** (priced at 1.25× input = 12.5× cache read).
2. **Uncapped pinned skills & inline `responsibilities` (`READ` `skill-library.ts:260-282`, `session-prompt.ts:28-36`):** Every role in `release.json` pins `monomind-release-rules` (1,301 tok) + a second skill (295–1,172 tok) verbatim into its system prompt; `release-captain` adds **3,509 tok** of `responsibilities` + **2,472 tok** pinned skills + ~650 tok `buildRolePrompt` boilerplate = **~6,630 tok** of monomind prompt repeated across 97 calls (~643k token-reads).
3. **Long-running `cache_read` accumulation:** `release-captain` hit `maxCtx = 109,389` tok (`qjoz`) and `76,939` (`vtdc`); `builder` hit `99,969`. Bus messages are tiny (25 msgs = 2,087 tok in `vtdc`), but `tool_result` traffic added **70,375 tok** (`vtdc`, 278 calls) into growing contexts.

---

## 5. Waste Ranked by `Tokens × Frequency`

| Rank | Waste Item | Size × Freq | Cache Class | Why It Is Waste |
|---:|---|---|---|---|
| 1 | Org `session_scope: "task"` repeated cold prefix | 18k–34k × 15–16 extra sessions = **~270k–480k / run** | **Fresh `cache_creation` (12.5× read)** | Sequential tasks on `publisher`/`builder`/QA rebuild identical ~22k–29k prefixes from scratch. |
| 2 | Org pinned skills + `release-captain` 3.5k `responsibilities` | 2.1k–6.0k × 290–492 calls = **~1.0M–1.8M reads + 60k–90k writes** | Cached prefix | `monomind-release-rules` pasted into all 10 roles; `release-captain` rules pasted instead of `org_skill_load`. |
| 3 | `UserPromptSubmit:route` noise (`skipped`, `[BUDGET_BREACHED]`, `[COST]`, `[MONOGRAPH] Top files`) | 160–210 × 10–30 prompts = **1.6k–6.3k / session** | **Fresh / prompt** | Injects "dashboard not running" & live `$` spend into the model every turn; `Top files` had 0/15 use in `2026-12-16-prompt-audit-findings.md`. |
| 4 | Default MCP roster bloat (8 rarely-used write/admin/org tools + `monomind_tool_search`) | **~1,545–1,700 tok** × 10–30 turns | Cached prefix (if not deferred) | `memory_kg_ingest` (580), `memory_core_patch` (203), `memory_feedback` (192), `knowledge_remove` (168), `monomind_tool_search` (155), `memory_pattern-*` (282), `org_skill_show` (121), `knowledge_ingest` (120) advertised in every session; Claude Code cannot call unadvertised tools via `monomind_tool_search` (`mcp-client-roster.ts:41-44`). |
| 5 | `--all-packs` listings (87 skills, 93 cmds, 83 agents) | **10,164 tok** (12,521 Kimi) × turns | Cached prefix | Exceeds Claude Code's 1% skill-listing budget; degrades selection accuracy (arXiv 2605.24050). |
| 6 | Multi-platform `AGENTS.md` 5-block duplication | **~1,067 tok** × turns | Cached prefix | Codex/OpenCode/Kimi init appends 3 separate `agents-md` + 2 `instructions` blocks repeating the same rules. |
| 7 | `SessionStart:session-restore` duplicate & stale lines | **~480 tok** × turns | Cached prefix (unstable counts) | Re-injects `.agents/shared_instructions.md` (370 tok, duplicates `CLAUDE.md`) + `[MONOGRAPH_ACTIVE]` grep mandate (contradicts #892) + live graph node counts. |

---

## 6. Current 2026 Evidence (Prompt Caching, Deferred Tools, Skill Listings)

- **Prompt caching & prefix stability:** Anthropic evaluates prefixes strictly in order `Tools → System → Messages`; cache writes cost **1.25×** (5-min TTL) or **2×** (1-hr TTL) while cache reads cost **0.1×** (90% off). Any dynamic token (timestamps, live node counts, mutating tool lists) before a breakpoint invalidates the entire downstream cache ([Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)). Monomind's `tools: { listChanged: false }` (`mcp-stdio-handler.ts:183`) protects the tool prefix, but `session-restore` still emits live graph counts (`77672 nodes · 191655 edges`) and `route` emits live `$` spend every turn.
- **Deferred MCP tools (`ToolSearch`):** Claude Code defers MCP schemas by default (`ENABLE_TOOL_SEARCH`), sending only a lightweight name index (~76 tok for Monomind's 16 tools vs 2,985 tok eager) and loading schemas on demand without breaking prefix caching ([Claude Code MCP Docs](https://code.claude.com/docs/en/mcp); [Cursor Dynamic Context Discovery](https://cursor.com/blog/dynamic-context-discovery): -46.9% tokens). **Implication:** On Claude Code with `ToolSearch` on, shrinking MCP schemas saves far less than trimming `route` and `session-restore`; on non-deferred hosts (Codex, OpenCode, Kimi, or `ENABLE_TOOL_SEARCH=false`), shrinking the 16-tool roster directly saves 1.4k–1.7k tok/session.
- **Skill listings & progressive disclosure:** The `SKILL.md` standard ([agentskills.io](https://agentskills.io)) loads Tier-1 frontmatter (~78–100 tok/skill) at startup and full bodies on demand; Claude Code budgets 1% of the context window for skill listings ([Claude Code Skills Docs](https://code.claude.com/docs/en/skills)). Benchmarks show curated small sets (≤3 focused modules) help (+16.6 pts in [SkillsBench](https://arxiv.org/abs/2602.12670)), while large libraries degrade selection (up to -21% at 202 skills) and bloated repo context files raise cost >20% without improving success ([Gloaguen et al., arXiv 2602.11988v3](https://arxiv.org/html/2602.11988v3)).

---

## 7. Concrete Implementation Checklist (Next PRs, Ranked)

1. **`route-handler.cjs` (`S`):** Never print `[SECOND BRAIN] skipped` to stdout (log to stderr/file only); move `[BUDGET_BREACHED]`/`[COST]` to `statusline.cjs` (not model context); gate `[MONOGRAPH] Top files` behind `MONOMIND_ROUTE_GRAPH=1` (default off).
2. **`session-restore` (`S`):** Skip `[SHARED_INSTRUCTIONS]` when `CLAUDE.md` is present; remove `[MONOGRAPH_ACTIVE]`, `[INFO]`, `[REGISTRY]`, `[KNOWLEDGE_PRELOADED]`; drop live node/edge counts from `[MONOGRAPH_CONTEXT]`.
3. **Multi-platform `AGENTS.md` generator (`S`):** Emit one shared `<!-- monomind-block:agents-md -->` block instead of per-platform duplicates for Codex/OpenCode/Kimi.
4. **Default MCP roster (`S–M`):** Trim `LEAN_ADVERTISED_TOOLS` from 16 → 8 (`monograph_brief`, `monograph_impact`, `monograph_query`, `monograph_context`, `pick`, `knowledge_search`, `memory_kg_search`, `memory_pattern-search`), dropping `monomind_tool_search` and moving write/org tools to `--toolsets` or CLI commands.
5. **Org runtime (`M`):** Enforce a 4 KB (~1,000 tok) cap on pinned skills + `instructions_file` in `roleSkillGuidance()` (`skill-library.ts:260`) with `org validate` warning; move `release-captain` playbook + `monomind-release-rules` to `skill_pool`; switch sequential worker roles in `release.json` to `session_scope: "role"` (or add `session_scope: "role-per-phase"`) to eliminate 15+ cold cache writes per release.
6. **`context report` (`S`):** Include `route` with a real graph fixture and `PreToolUse` estimates in `hook-text.ts`, and report both model-facing and wire MCP schema sizes in `report.ts:242`.
