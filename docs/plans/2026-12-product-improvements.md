# Monomind Product Improvements — Late-2026 State-of-the-Art Review

- **Date:** 2026-12-22
- **Baseline:** Monomind v2.33.0 (`@monoes/monomindcli` 2.33.0, `@monoes/monograph` 4.0.8)
- **Scope:** Product-level opportunities comparing Monomind against the late-2026 state of the art across agent CLIs, MCP, memory & code-graph tools, multi-agent orchestration, and context injection.

---

## Context & Baseline

Between v2.29 and v2.33, Monomind closed many foundational gaps: a lean 15-tool default MCP roster, working-tree-aware Monograph freshness, C/C++/C# call extraction, optional SCIP import, single-valued temporal KG supersession, Stop-hook session distillation, periodic 60s org checkpoints, direct-API Vercel `builtin_tools` + `agent serve`, and OIDC npm trusted publishing.

### Where Monomind already leads in late 2026

- **Governed autonomous orgs (`orgrt`):** Cryptographically signed org definitions verified fail-closed, cross-role/cross-respawn token & USD budgets, scheduled catch-up runs, and completion evidence pinned to local git heads.
- **Cross-host Mesh:** A local Unix-socket hub on SQLite connecting 10+ coding-agent hosts through native hooks, whereas Claude Code Agent Teams are Claude-only.
- **Task-scoped graph context:** `monograph_brief` combines entry points, callers, covering tests, docs, and blast radius in a single call, offline via SQLite + tree-sitter WASM.
- **Local-first provenance & privacy:** Apache 2.0, local SQLite stores, per-origin KG claim ledger with rollback, and honest per-surface retrieval reporting.

### Open issues excluded (not repeated below)

To avoid duplicating active work, this document excludes items already tracked in open GitHub issues on `monoes/monomind` as of 2026-12-22:

- `#948` — Antigravity runner shutdown hang on `result` event
- `#944` — Windows `monodesign` live-server test failure
- `#929` — `agent exec` direct-API fast path & persistent `agent serve`
- `#900` — Second Brain injection calibrated fused-score gate & memory-off A/B
- `#891` — Monograph optional compiler-backed SCIP index import
- `#888` — Monograph confidence-filtered graph context block in grep hints
- `#869` — 2026-11 code graph & knowledge graph audit epic
- `#723` — Paid 30-task outcome A/B eval and dev-org vs. native-subagents comparison

---

## Ranked Product Opportunities (1–11)

| Rank | Opportunity | Domain | Effort | Risk |
|---:|---|---|---|---|
| 1 | Native Plugin/Marketplace Distribution & Unified `.agents/skills` | Agent CLIs / Context | L | Medium |
| 2 | MCP Tool Annotations, `outputSchema` & Composable Toolsets | MCP | M | Low |
| 3 | Generic ACP (Agent Client Protocol) Runner in `orgrt` | Orchestration / CLIs | L | Medium |
| 4 | Default-Deny Network Egress & Shared OS Sandbox Runtime | Orchestration / Security | M–L | Medium–High |
| 5 | OpenTelemetry GenAI (`gen_ai.*`) Tracing Across Org Bus, MCP & Hooks | Orchestration / Observability | M | Low |
| 6 | Merkle-Tree Incremental Monograph Sync (Sub-Second Edits) | Code Graph | L | Medium |
| 7 | Sandboxed Code-Mode Tool Composition for Multi-Hop Queries | Context / MCP | M | Medium |
| 8 | Push-Based Mesh Wakeup, Org Mailbox Bridge & Per-Transition Checkpoints | Orchestration | M | Low–Medium |
| 9 | Out-of-the-Box Semantic Memory & Portable Core Memory Blocks | Memory / Context | M | Medium |
| 10 | MCP Elicitation & Daemon-Verified Org Completion Evidence | MCP / Orchestration | M | Low–Medium |
| 11 | Async Non-Blocking Hooks & Native Host Statusline Stdin | Agent CLIs / Context | S | Low |

---

### 1. Native Plugin/Marketplace Distribution & Unified `.agents/skills`

- **What others do:** Claude Code plugins bundle skills, subagents, hooks, MCP servers, and LSP servers inside a single `.claude-plugin/plugin.json` manifest distributed via marketplaces, eliminating manual file copying into project repos ([Claude Code Plugins Reference](https://code.claude.com/docs/en/plugins-reference)). OpenAI Codex ([Codex Plugins Docs](https://developers.openai.com/plugins/build/plugins)) and GitHub Copilot CLI ([Copilot CLI Plugin Reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference)) also consume Claude-format plugins. In parallel, the Agent Skills open standard ([agentskills.io](https://agentskills.io)) — using `.agents/skills/<name>/SKILL.md` with progressive disclosure (frontmatter loaded at startup, full body on activation) — is now read natively by Codex, OpenCode, Gemini CLI ([Gemini CLI Skills Docs](https://geminicli.com/docs/cli/skills/)), Cursor, Copilot, and Kimi Code.
- **What monomind lacks:** `monomind init` still scaffolds and maintains large copied file trees (`.claude/`, `.opencode/`, `.gemini/`, `.kimi-code/`), requiring hash-guarded self-heal helpers, `init upgrade`, and `--setup-dir` workarounds to avoid polluting user repositories. Skills are duplicated across multiple platform directories instead of emitting one canonical `.agents/skills` tree.
- **Concrete proposal:**
  1. Ship Monomind's core and opt-in packs as a Claude-format plugin + marketplace (`mastermind` plugin so `/mastermind:*` namespacing stays intact), declaring hooks and the pinned MCP server in the plugin manifest.
  2. Consolidate all non-Claude skill installation onto a single `.agents/skills/` directory conforming strictly to the `agentskills.io` `SKILL.md` schema, retiring duplicated `.gemini/skills`, `.opencode/skills`, and `.kimi-code/skills` copies.
  3. Reduce `monomind init` in plugin-managed projects to creating only project-local `.monomind/` state and optional repo rules.
- **Effort:** `L`
- **Risk:** Medium — Plugin-packaged skills are always namespaced and cannot be casually edited in-place per project; third-party marketplaces do not auto-update by default. Mitigate by keeping `monomind init` behind a `--as-plugin` opt-in first and documenting the migration path clearly.

---

### 2. MCP Tool Annotations, `outputSchema` & Composable Toolsets

- **What others do:** MCP 2025-11-25 and the stateless 2026-07-28 revision ([MCP 2025-11-25 Changelog](https://modelcontextprotocol.io/specification/2025-11-25/changelog), [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)) standardize tool `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), human-readable `title`, and `outputSchema` / `structuredContent`. Claude Code uses `readOnlyHint` to parallelize read-only MCP calls, retries `idempotentHint` calls, and natively defers large MCP tool catalogs via `ToolSearch` ([Claude Code MCP Docs](https://code.claude.com/docs/en/mcp)). Official servers like GitHub's MCP server ([github/github-mcp-server](https://github.com/github/github-mcp-server)) expose composable `--toolsets` and a `--read-only` flag rather than a single fixed profile.
- **What monomind lacks:** While v2.33 already supports `server/discover` and protocol version negotiation in `packages/@monomind/cli/src/mcp-stdio-handler.ts`, `MCPTool` (`packages/@monomind/cli/src/mcp-tools/types.ts`) still lacks `title`, `annotations`, and `outputSchema`, and `tools/list` strips everything except `{ name, description, inputSchema }`. The server also declares `tools: { listChanged: true }` without ever emitting `notifications/tools/list_changed`, and relies on `monomind_tool_search` returning schemas that hosts cannot call unless advertised.
- **Concrete proposal:**
  1. Extend `MCPTool` and `tools/list` to emit `title` and `annotations` across all tools: mark read-only graph/search/pick tools (`monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context`, `knowledge_search`, `memory_kg_search`, `pick`, `org_skill_show`) with `readOnlyHint: true, idempotentHint: true`, and `knowledge_remove` with `destructiveHint: true`.
  2. Add `outputSchema` and return `structuredContent` alongside text for the highest-frequency tools (`monograph_brief`, `monograph_impact`, `knowledge_search`, `pick`).
  3. Replace the coarse `lean`/`core`/`full` env switches with composable `--toolsets graph,memory,knowledge,orgs,mesh` and `--read-only` flags, and stop declaring `listChanged: true` until dynamic list-change notifications are actually emitted.
- **Effort:** `M`
- **Risk:** Low — Additive wire fields are ignored by older MCP clients. Add a contract test validating `structuredContent` against each tool's `outputSchema` so schemas never drift.

---

### 3. Generic ACP (Agent Client Protocol) Runner in `orgrt`

- **What others do:** The Agent Client Protocol ([agentclientprotocol.com](https://agentclientprotocol.com)), pioneered by Zed and now backed by a stabilized public agent registry ([ACP Agent Registry Stabilized](https://agentclientprotocol.com/announcements/acp-agent-registry-stabilized)), acts as an "LSP for coding agents" — standardizing multi-turn sessions, streaming Markdown, structured diffs, permission approvals, and sub-agent nesting over JSON-RPC stdio/HTTP across multiple agent CLIs.
- **What monomind lacks:** `packages/@monomind/cli/src/orgrt/runner-specs.ts` maintains 18 bespoke subprocess adapters (`claude`, `codex`, `opencode`, `antigravity`, `kimicode`, `grok`, `qwen`, `crush`, `copilot`, `pi`, `cline`, `aider`, `kilo`, etc.), each with custom flag builders, NDJSON parsers, and the brittle markdown Fence Protocol for tool calls. Every upstream CLI change causes regressions (e.g., argv length limits, Windows shims, shutdown hangs).
- **Concrete proposal:**
  1. Build a single generic `AcpAgentRunner` in `packages/@monomind/cli/src/orgrt/` that speaks ACP over stdio, mapping ACP session/turn/tool/approval events directly onto `AgentMessage` and `OrgBus`.
  2. Provide thin presets for ACP-compatible runtimes (starting with Gemini CLI and ACP-native CLIs) and allow users to plug in *any* ACP registry agent via `"runtime": "acp", "adapter_config": { "command": [...] }` without waiting for a Monomind release.
  3. Use ACP's native tool/permission protocol instead of the Fence Protocol wherever supported.
- **Effort:** `L`
- **Risk:** Medium — Not every existing runtime supports ACP cleanly (e.g., `aider`, older CLI versions), and vendor-specific auth/sandbox flags still need thin preset wrappers. Keep `claude`, `codex`, and `vercel` native runners intact while routing new and long-tail CLIs through ACP.

---

### 4. Default-Deny Network Egress & Shared OS Sandbox Runtime

- **What others do:** Anthropic open-sourced `@anthropic-ai/sandbox-runtime` ([Claude Code Sandboxing Docs](https://code.claude.com/docs/en/sandboxing), [anthropic-experimental/sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime)), combining Seatbelt (macOS) and bubblewrap (Linux) with a host-side proxy allowlist that denies outbound network access by default. Vercel Sandbox ([Vercel Sandbox Firewall Docs](https://vercel.com/docs/sandbox/concepts/firewall)) similarly enforces host-level egress firewalls with domain allowlists and credential brokering outside the guest so sandboxed code cannot bypass them or read raw API keys.
- **What monomind lacks:** Org roles have strong signed configs and filesystem/authority masks, but outbound network egress is still wide open by default. In addition, Monomind maintains its own platform-specific Seatbelt, bubblewrap, and Windows restricted-token wrappers, which repeatedly hit subtle host quirks (nested Seatbelt failures, Windows Schannel/logon SID restrictions).
- **Concrete proposal:**
  1. Add a signed `policy.network.allowDomains` field to `OrgDefSchema` enforced via a lightweight host-side HTTP/CONNECT proxy injected into role environments (`HTTP_PROXY`/`HTTPS_PROXY` + kernel network namespace restriction where available). Pre-populate sensible presets for the configured model provider, npm/PyPI registries, and git forge.
  2. Ship an `org validate` warning for open-egress roles in one minor release, then flip to default-deny egress in the following minor.
  3. Spike replacing custom macOS/Linux confinement code in `orgrt` (for both subprocess runners and `vercel` `builtin_tools: true` roles) with `@anthropic-ai/sandbox-runtime`.
- **Effort:** `M` (egress allowlist) to `L` (sandbox-runtime migration)
- **Risk:** Medium–High — Default-deny egress will break roles that hit undocumented APIs or private registries if error messages are unclear. Mitigate by logging blocked hostnames prominently on `OrgBus` and in the dashboard with a one-command `org set` allowlist hint.

---

### 5. OpenTelemetry GenAI (`gen_ai.*`) Tracing Across Org Bus, MCP & Hooks

- **What others do:** OpenTelemetry's GenAI Semantic Conventions ([OTel GenAI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)) standardize spans, attributes, and metrics for model calls, token usage, tool executions, and multi-agent handoffs (`gen_ai.agent.*`), with W3C Trace Context propagated across MCP `_meta` and inter-agent messages. Claude Code exports OTel metrics and `hook_execution_*` events natively ([Claude Code Monitoring Docs](https://code.claude.com/docs/en/monitoring-usage)), and observability platforms like Arize Phoenix ([Phoenix Claude Code Integration](https://arize.com/docs/phoenix/integrations/coding-agents/claude-code)), Langfuse, and Datadog ingest them out of the box.
- **What monomind lacks:** `OrgBus` (`packages/@monomind/cli/src/orgrt/bus.ts`) emits custom `bus.jsonl`, `context.jsonl`, and `packets.jsonl` logs, while hooks write separate JSONL files (`route-outcomes.jsonl`, `pick-adherence.jsonl`). Teams cannot trace a request end-to-end across a boss role, spawned worker role, `agent exec` child, and MCP tool calls in standard APM/LLM observability tools.
- **Concrete proposal:**
  1. Add an opt-in OTLP/HTTP exporter (`MONOMIND_OTLP_ENDPOINT` or `monomind init --telemetry`) that subscribes to `OrgBus`, MCP `tools/call`, and hook lifecycle events, emitting `gen_ai.*` spans with token/cost/model/tool attributes.
  2. Propagate W3C `traceparent` across `org_send` mailbox envelopes, Mesh messages, and `agent exec` child environments so multi-agent runs render as a single distributed trace.
  3. Redact or omit prompt/file bodies by default (`MONOMIND_OTEL_CAPTURE_CONTENT=0`) to preserve Monomind's local-first privacy posture.
- **Effort:** `M`
- **Risk:** Low — Strictly opt-in with zero runtime overhead when unconfigured. Keep `bus.jsonl` as the local audit ledger so offline/dashboard workflows remain unchanged.

---

### 6. Merkle-Tree Incremental Monograph Sync (Sub-Second Edits)

- **What others do:** Cursor's codebase indexer ([Cursor Secure Codebase Indexing](https://cursor.com/blog/secure-codebase-indexing)) maintains a Merkle tree of file and directory content hashes so startup checks take milliseconds and edits trigger surgical branch deltas (cutting time-to-first-query from 7.87s to 525ms). Aider's repo map ([Aider Repo Map Docs](https://aider.chat/docs/repomap.html)) computes lightweight centrality-ranked symbol maps on demand per request without multi-second full rebuilds.
- **What monomind lacks:** Monograph v4.0.8 skips no-op rebuilds instantly and caches AST extractions, **but whenever any source file changes**, `buildIncrementalAsync` still runs the full pipeline (~13s+ on Monomind's own repository), and `monograph watch` is off by default. During active editing sessions, the graph goes stale between edits and agents lose trust in it.
- **Concrete proposal:**
  1. Persist a per-directory Merkle hash tree in `.monomind/monograph.db` so dirty-file discovery runs in <20ms without spawning `git status`.
  2. On `PostToolUse(Write|Edit)` or `monograph watch`, re-parse and re-link *only* the modified files and their 1-hop reverse importers/callers inside a single SQLite transaction (target <300ms for a typical 1–5 file edit).
  3. Defer global aggregate phases (Leiden community clustering, god-node centrality, `GRAPH_REPORT.md`) to the existing 60-second idle timer.
- **Effort:** `L`
- **Risk:** Medium — Incremental edge invalidation across re-exports, barrel files, and workspace packages is notoriously tricky to keep exact. Mitigate with a CI property test that replays real multi-commit sequences incrementally and asserts node/edge parity against a clean full build.

---

### 7. Sandboxed Code-Mode Tool Composition for Multi-Hop Queries

- **What others do:** Anthropic's Programmatic Tool Calling ([Anthropic: Advanced Tool Use](https://www.anthropic.com/engineering/advanced-tool-use)) and Cloudflare's Code Mode ([Cloudflare: Code Mode](https://blog.cloudflare.com/code-mode/)) let models compose multiple tool calls inside a lightweight sandboxed script, filtering and joining intermediate results locally before returning a compact answer to the context window — cutting token usage dramatically on multi-step exploration.
- **What monomind lacks:** Monomind's December 2026 agent evaluation (`doc/reports/graph-agent-eval-2026-12.md`) showed that advertising more tools and multi-turn graph exploration added +25k–52k tokens per trial with no localisation gain. Answering compound architectural questions ("which exported route handlers in `orgrt/` touch filesystem writes without a policy check, and which tests cover them?") still requires 4–6 LLM round-trips chaining `monograph_query`, `monograph_context`, and `monograph_impact`, dumping raw intermediate JSON into context.
- **Concrete proposal:**
  1. Prototype a single read-only MCP tool (`monomind_query_script`, opt-in initially) that executes a short agent-authored JS snippet inside an isolated worker (`node:vm` / QuickJS WASM, zero filesystem/network access, 2s CPU cap, 4 KB output cap) exposing typed, read-only helpers for Monograph (`search`, `callers`, `callees`, `tests`, `impact`), Second Brain (`searchDocs`), and Memory KG (`searchKg`).
  2. Benchmark it on the existing `tests/eval/loc` 19-task harder set (4–8 gold files) against plain grep and `monograph_brief` before deciding whether to promote it into the default lean roster.
- **Effort:** `M`
- **Risk:** Medium — Sandbox escape or runaway queries are the primary risks; mitigate with a read-only SQLite connection (`readonly: true`), strict query row caps, and an OS-level worker timeout. Also verify that smaller models write valid scripts reliably without retry loops.

---

### 8. Push-Based Mesh Wakeup, Org Mailbox Bridge & Per-Transition Checkpoints

- **What others do:** Claude Code Agent Teams ([Claude Code Agent Teams Docs](https://code.claude.com/docs/en/agent-teams)) provide shared task lists, direct inter-agent mailboxes, and `TeammateIdle`/`TaskCompleted` hooks that wake idle teammates automatically. Durable orchestrators like LangGraph ([LangGraph Persistence Docs](https://docs.langchain.com/oss/python/langgraph/persistence)) checkpoint after every super-step so crashes never lose completed state.
- **What monomind lacks:** Monomind's cross-host Mesh (`cli/src/mesh/hub.ts`) is a major differentiator, but message delivery is pull-only at prompt boundaries, org roles and `agent exec` sessions only check Mesh mail once at startup, and `mesh send` cannot deliver into a running `OrgDaemon` role mailbox. Meanwhile, `OrgCheckpoint` is rewritten on a 60-second timer rather than on every `TaskDag` state transition.
- **Concrete proposal:**
  1. Bridge Mesh addresses (`org:<name>/<role>`) directly into `OrgDaemon.deliver()` and expose org-to-mesh replies so an interactive Claude Code, Codex, or OpenCode session can collaborate live with a background org.
  2. Add a `Stop`-hook wakeup mode (`mesh-inbox --on-stop`) for interactive sessions that delivers pending high-priority (`ask`) Mesh messages before the session goes idle, with a per-thread hop limit to prevent infinite ping-pong loops.
  3. Wire `TaskDag` mutations to a debounced (e.g., 500ms) atomic `OrgCheckpoint` write so hard kills (`SIGKILL`/OOM) lose zero completed task transitions.
- **Effort:** `M`
- **Risk:** Low–Medium — Unbounded wakeup hooks can burn tokens in idle loops; mitigate by waking only on explicit `ask` messages (never `fyi`), capping consecutive auto-wakes per session, and disabling wakeups under `CI` or headless runs.

---

### 9. Out-of-the-Box Semantic Memory & Portable Core Memory Blocks

- **What others do:** Mem0 ([mem0ai/mem0](https://github.com/mem0ai/mem0)) and Supermemory ([Supermemory Claude Code Docs](https://supermemory.ai/docs/integrations/claude-code)) provide hybrid semantic + keyword retrieval out of the box with minimal setup. Letta / MemGPT ([Letta MemGPT Concepts](https://docs.letta.com/concepts/memgpt)) gives agents small, structured, self-editable "core memory" blocks pinned in context alongside archival search. Claude Code auto-memory ([Claude Code Memory Docs](https://code.claude.com/docs/en/memory)) loads a concise 200-line memory file automatically on every session — but locks that memory to Claude Code.
- **What monomind lacks:** On a default `monomind init`, the 768d embedding model (`Alibaba-NLP/gte-modernbert-base`) and ONNX runtime (~500 MB) are not downloaded, so Second Brain and Memory silently run keyword-only FTS5 until the user manually runs `monomind download-embeddings`. Furthermore, while Monomind has a strong temporal KG and archival Second Brain, it lacks a compact, agent-editable, token-budgeted "core memory block" shared across Claude Code, Codex, OpenCode, and Antigravity.
- **Concrete proposal:**
  1. Reuse a single lightweight quantized 384d model (such as Monograph's ~88 MB `snowflake-arctic-embed-xs`) as the fast default for first-use provisioning (keeping `gte-modernbert-base` as an opt-in high-accuracy tier, leveraging the per-vector `model`/`dimensions` tracking already in `memory_embeddings`), behind `MONOMIND_NO_AUTO_INSTALL=1`.
  2. Add a portable `memory_core` block per project (strictly capped at 2 KB / ~500 tokens, stored in `.monomind/memory/core.md` and editable via a single atomic patch tool) injected at `SessionStart` across all Tier-1 and Tier-2 hosts, positioned explicitly as **cross-host** project memory rather than competing with Claude-only auto-memory.
- **Effort:** `M`
- **Risk:** Medium — Any automatic download must remain transparent and opt-out (`MONOMIND_NO_AUTO_INSTALL=1`) and must never block org runs or CI. Enforce the 2 KB cap strictly so the core block never becomes a dumping ground.

---

### 10. MCP Elicitation & Daemon-Verified Org Completion Evidence

- **What others do:** MCP Elicitation ([MCP 2025-11-25 Changelog](https://modelcontextprotocol.io/specification/2025-11-25/changelog), [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)) standardizes interactive Form Mode (JSON Schema) and URL Mode (for sensitive auth/secrets) so an MCP server can request structured user confirmation or missing input mid-call inside the host UI. On the autonomous verification side, Factory Missions ([Factory Missions Overview](https://docs.factory.com/missions/overview)) independently validate agent deliverables against the running workspace rather than trusting self-reported status.
- **What monomind lacks:** Human-in-the-loop org flows (`monomind org questions`, `org answer`, reviewing/signing org diffs) force users out of their agent session into a separate CLI or browser tab; MCP Elicitation is not implemented. Separately, `run_config.completion_evidence` validates the shape and git head of `org_task_done`, but trusts the `exitCode` and `output` reported by the role instead of offering daemon-side verification, and scheduled orgs lack rolling time-window USD caps.
- **Concrete proposal:**
  1. Add capability-gated MCP Elicitation support in `mcp-stdio-handler.ts`: when a client advertises `capabilities.elicitation`, use Form Mode for answering pending org questions, confirming destructive `knowledge_remove --purge` calls, and approving signed `org set` config diffs (falling back to CLI instructions when unsupported).
  2. Add an opt-in `run_config.completion_evidence_verify: true` mode in `orgrt/completion-gate.ts` where the daemon independently re-runs declared evidence commands inside the role's sandboxed worktree and compares exit codes.
  3. Add rolling `run_config.budget_window: { usd, per: "day" | "week" | "month" }` enforcement before each scheduled org tick.
- **Effort:** `M`
- **Risk:** Low–Medium — MCP Elicitation support varies across hosts, so capability checks and non-interactive fallbacks are mandatory. Daemon-side evidence re-runs can double test runtime if misused; keep them opt-in and scoped to fast verification commands with explicit timeouts.

---

### 11. Async Non-Blocking Hooks & Native Host Statusline Stdin

- **What others do:** Claude Code hooks ([Claude Code Hooks Docs](https://code.claude.com/docs/en/hooks)) support `async: true` for fire-and-forget handlers and `if` matcher filters so telemetry and capture hooks add zero latency to user prompts and tool calls. Claude Code's statusline ([Claude Code Statusline Docs](https://code.claude.com/docs/en/statusline)) pipes authoritative session JSON (model, live USD cost, context usage, rate limits) directly to the script's stdin.
- **What monomind lacks:** In `packages/@monomind/cli/src/init/settings-generator-hooks.ts`, every generated hook — including pure side-effect handlers (`post-edit`, `post-task`, `pre-agent` adherence logging, `subagent-start`/`stop`, `session-end`) — still executes synchronously, spawning a blocking Node process on every tool event. Meanwhile, `statusline.cjs` still computes local heuristics instead of trusting the host's stdin payload where present.
- **Concrete proposal:**
  1. Emit `async: true` on all non-gating, non-injecting hooks in `settings-generator-hooks.ts` (keeping `pre-bash`, `pre-write`, `pre-search`, `route`, `session-restore`, and `kg-distill` synchronous).
  2. Update `statusline.cjs` to parse Claude Code's stdin JSON for authoritative model, cost, and context percentage, reserving Monomind's own fields for signals the host does not know (Monograph freshness, active org count/spend, unread Mesh messages).
- **Effort:** `S`
- **Risk:** Low — Isolated change to generated Claude Code settings and `statusline.cjs`. Gate `async: true` to hosts that support it in their hook schema so Tier-2 configs remain valid.

---

## What Monomind Should NOT Do

1. **Do NOT compete with host-native LSPs or `rg` for exact symbol navigation.**
   Claude Code LSP plugins, Serena ([oraios/serena](https://github.com/oraios/serena)), and editor LSPs already provide compiler-grade go-to-definition and references. Monomind's own December 2026 evaluation (`doc/reports/graph-agent-eval-2026-12.md`) confirmed that Monograph does not beat `grep` on simple file localisation. Monograph's durable moat is *task-scoped* intelligence (`monograph_brief`, blast radius, affected tests, dead code, cross-package impact) — lean into that and defer exact symbol lookup to the host.
2. **Do NOT keep expanding `monobrowse` as a general-purpose browser automation driver.**
   Chrome DevTools MCP ([ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)), Playwright MCP, and Claude in Chrome are host-native and far better resourced. Keep `monobrowse` focused on what `monodesign` and interactive login-handoff workflows strictly require, rather than maintaining a 28-tool general browser surface.
3. **Do NOT implement A2A (Agent2Agent) server/client federation yet.**
   Although A2A ([a2a-protocol.org](https://a2a-protocol.org/latest/specification/)) is now under the Linux Foundation, its adoption is centered on enterprise SaaS-to-SaaS remote agents rather than local developer coding-agent workflows. Investing in ACP (#3) and the local Mesh (#8) delivers immediate value to Monomind users; revisit A2A only if cross-organization remote agent federation becomes a concrete user demand.
4. **Do NOT add more bespoke per-CLI subprocess runners or expand the 200+ hidden MCP tool surface.**
   Maintaining 18 custom CLI flag/stream parsers and 231 mostly unadvertised MCP tools creates ongoing breakage and token overhead. New runtimes should land via ACP (#3), and CLI-only backend handlers should be direct imports rather than hidden MCP tools.
5. **Do NOT re-introduce coercive "graph-first" or "always-store-memory" prompt mandates.**
   Both published coding-agent studies and Monomind's December 2026 eval show that forcing tool use via `CLAUDE.md` mandates increases token spend (+8k–48k tokens) and can lower accuracy (-0.13 Acc@5 on title-only tasks). Any new context injection or routing rule should pass an offline or A/B eval before becoming a default.
6. **Do NOT pivot to a hosted cloud SaaS or lock into a single model vendor.**
   Monomind's strongest market position in 2026 is being the **Apache 2.0, local-first, model- and host-agnostic** governance/memory/graph layer for coding agents. Vendor-locked or cloud-only features would surrender that moat to first-party offerings from Anthropic, OpenAI, and Google.
