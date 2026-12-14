# Code graph agent eval: grep, graph tools, graph-first rule, hints (#892, #888)

Date: 14 December 2026. Product code at `1920acc28` plus the #888 hint block (`5b3c2f245`). **No default was changed.** Spend: **USD 31.62** of a USD 50 cap, all on `claude-sonnet-5-5`.

## Result

Nothing beat grep. On 30 real localisation tasks from this repository, no arm told apart from plain grep on file Acc@5. Every paired McNemar p is 0.22 or higher. Hit@5 (at least one gold file in the top 5) was 90% in every arm. The measurable effects are on adoption and tokens:

1. **Agents do not use the graph tools on their own.** With the 22 default tools advertised and no instruction to use them, the agent called a graph tool in 0 of 59 trials. The 6-tool lean profile got 2 of 59.
2. **Advertising the tools costs tokens for no gain.** With the 22 default tools, a trial used 25k to 36k more tokens than grep or the lean profile, and the CIs exclude 0. The lean profile cost about the same as grep.
3. **The "graph-first" rule makes agents call the graph (49 of 58 trials) without better localisation.** Acc@5 against grep was +0.07 on the full issue text but -0.14 on the title alone (5 tasks lost, 1 gained, p=0.22). Earlier work (arXiv 2608.13568) saw this same direction: forcing semantic-first lowered success.
4. **Hints (one-line and the #888 block) changed nothing measurable.** On the full text the one-line hint used 10k fewer tokens than grep (CI excludes 0); on the title alone neither hint differed from grep.

## Recommendations (for a person to decide; not applied)

| Question | Recommendation | Evidence |
|---|---|---|
| CLAUDE.md "ALWAYS call monograph_query BEFORE grep" | Drop the mandate. If anything stays, make it optional: the graph for callers, impact and tests, not as a gate before grep. | No accuracy gain on either variant. The title-only variant points the other way (-0.14 Acc@5, CI [-0.32, 0.00]). It adds 9k to 37k tokens. |
| Default MCP tool set (22 advertised) | Advertise the lean 6 (`monograph_query`, `monograph_brief`, `monograph_impact`, `monograph_context`, `pick`, `monomind_tool_search`) and keep the other 16 callable by name through `monomind_tool_search` (aliases). | Lean vs 22-tool on the same tasks: -25k tokens [-36k, -12k] (full text) and -28k [-44k, -14k] (title only). Acc@5 +0.03 and -0.07, both within noise. Free-choice adoption was 0/59 with 22 tools and 2/59 with 6. |
| One-line `[MONOGRAPH_HINT]` (on by default) | Keep. | It is cheap (hook p50 ~110 ms) and no worse. On full text it used 10k fewer tokens than grep [-20k, -1k]. |
| #888 `[MONOGRAPH_CONTEXT]` block | **Keep off by default** (`MONOMIND_HINT_CONTEXT=1` to try it). | Against the one-line hint: Acc@5 -0.03 [-0.10, 0.00] on full text and +0.04 [0.00, 0.11] on title only. Tokens -2k and +6k, both CIs span 0. This is not the clear "no worse" the acceptance asks for. |

## Harness

All of it is in `tests/eval/loc/`, and no test run executes it.

- `prepare.mjs` (free) turns each `task-spec.json` entry (a closed issue and the first commit that fixed it) into three things:
  - A snapshot: `git archive` of the fix's parent, so no later history. `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json`, `.monomind/` and the other client trees are removed. The result is committed as one fresh commit, and a monograph graph is built with this checkout's CLI under a throwaway `HOME` with every XDG directory inside it.
  - The gold set: the source files the fix changed (no tests, docs or generated trees, no files the fix added), plus the innermost functions in the parent graph that the diff touches.
  - The prompt: the issue title and body, redacted. Links, repository paths, code file names, line numbers, gold file stems and changed symbol names are removed when they cannot be plain words. Raw and redacted text are both in `tasks.json`.
- `run.mjs` (paid; a dry run unless given `--execute --model --max-usd --out`) runs `claude -p` once per task, arm and rep, in an APFS clone of the snapshot.
  - Every arm has built-in `Read`, `Grep` and `Glob` only, `--setting-sources project`, `--strict-mcp-config`, `--permission-mode dontAsk` (reads outside the trial directory are denied), `--effort medium`, `--no-session-persistence` and `ENABLE_TOOL_SEARCH=false`.
  - The monomind MCP server and the hooks get a throwaway `HOME`. The `claude` process kept the real `HOME` for its login (owner-approved).
  - A haiku probe confirmed the setup: no user MCP servers, no user CLAUDE.md text, and denied reads outside the trial directory. Every trial's init event confirms the tool list and MCP status.
  - The ledger is JSONL, one record per trial, and a rerun skips what it holds. It enforces a hard spend cap, charging an unreported cost at the per-trial cap.
- `report.mjs` computes per-arm rates with Wilson 95% intervals. It pairs each arm with a base arm per task: exact McNemar on Acc@5 and hit@5, and bootstrap 95% CIs (10,000 resamples over tasks) for the differences in Acc@5, tokens and cost.
- Ledgers of this run: `tests/eval/loc/results/2026-12-full.jsonl` and `2026-12-title.jsonl`. Regenerate the tables with `node tests/eval/loc/report.mjs <ledger> [--base <arm>]`.

The answer contract: the reply ends with `ANSWER: {"files": [...], "functions": ["path::name", ...]}`, up to 10 of each. **Acc@k** means every gold file is in the top k (LocBench's definition). **hit@k** means at least one is. Function scoring matches the file and the bare name. All 354 replies parsed. No trial had an error, a permission denial, or a native tool path outside its directory.

### Arms

| Arm | What the agent has |
|---|---|
| grep | Read, Grep, Glob; the snapshot's graph deleted |
| graph | + the monomind MCP server, default roster (22 tools), free choice |
| graph-first | graph + the monograph section `monomind init` writes into CLAUDE.md, appended to the system prompt |
| graph-lean | graph with `MONOMIND_MCP_PROFILE=lean` (6 tools) |
| hint-line | grep + the PreToolUse `Grep\|Glob` hook (`hook-handler.cjs pre-search`), today's one-line hint, graph nudge off |
| hint-block | hint-line + `MONOMIND_HINT_CONTEXT=1` (#888) |

### Tasks

There are 30 issues with 1 to 3 gold files each, spread over the CLI, org runtime, dashboard, monograph, monobrowse, knowledge and hooks code. They run from July to December 2026 (issues #40 to #913, listed in `task-spec.json`). Tasks whose fix touched only `.claude/helpers` were excluded.

Two variants:
- **full**: the redacted title and body.
- **title**: the redacted title alone, to make localisation harder.

Each variant ran 1 rep per task and arm. The title run stopped at its USD 17 ledger cap with 174 of 180 trials done; the 6 missing trials fall on different tasks and arms.

## Results

### Full text (180 trials, n=30 per arm)

| Arm | file Acc@1 | file Acc@5 | file hit@5 | func hit@5 | tokens mean / median | USD/trial | graph adoption |
|---|---|---|---|---|---|---|---|
| grep | 50% [33-67] | 77% [59-88] | 90% [74-97] | 78% (21/27) | 76k / 48k | 0.081 | 0/30 |
| graph | 50% [33-67] | 77% [59-88] | 90% [74-97] | 70% (19/27) | 101k / 87k | 0.087 | 0/30 |
| graph-first | 53% [36-70] | 83% [66-93] | 90% [74-97] | 74% (20/27) | 113k / 76k | 0.090 | 21/30 |
| graph-lean | 50% [33-67] | 80% [63-90] | 90% [74-97] | 74% (20/27) | 76k / 50k | 0.080 | 1/30 |
| hint-line | 50% [33-67] | 83% [66-93] | 90% [74-97] | 78% (21/27) | 66k / 53k | 0.077 | n/a (hint in 24/30) |
| hint-block | 50% [33-67] | 80% [63-90] | 90% [74-97] | 78% (21/27) | 64k / 46k | 0.080 | n/a (block in 25/30) |

Paired with grep (arm minus grep; bootstrap 95% CI; McNemar exact p, grep-only/arm-only wins):

| Arm | Acc@5 diff | McNemar | tokens diff | USD diff |
|---|---|---|---|---|
| graph | 0.00 [-0.13, 0.13] | 1.00 (2/2) | +25k [2k, 41k] | +0.006 [-0.004, 0.015] |
| graph-first | +0.07 [0.00, 0.17] | 0.50 (0/2) | +37k [22k, 56k] | +0.009 [0.001, 0.018] |
| graph-lean | +0.03 [-0.07, 0.17] | 1.00 (1/2) | 0k [-15k, 11k] | -0.001 [-0.010, 0.006] |
| hint-line | +0.07 [0.00, 0.17] | 0.50 (0/2) | -10k [-20k, -1k] | -0.005 [-0.011, 0.002] |
| hint-block | +0.03 [-0.07, 0.17] | 1.00 (1/2) | -12k [-37k, 6k] | -0.001 [-0.011, 0.007] |

### Title only (174 trials, n=29 per arm)

| Arm | file Acc@1 | file Acc@5 | file hit@5 | func hit@5 | tokens mean / median | USD/trial | graph adoption |
|---|---|---|---|---|---|---|---|
| grep | 41% [26-59] | 76% [58-88] | 90% [74-96] | 62% (16/26) | 93k / 77k | 0.099 | 0/29 |
| graph | 45% [28-62] | 72% [54-85] | 90% [74-96] | 65% (17/26) | 121k / 95k | 0.097 | 0/29 |
| graph-first | 52% [34-69] | 66% [47-80] | 90% [74-96] | 77% (20/26) | 99k / 91k | 0.088 | 28/29 |
| graph-lean | 45% [28-62] | 66% [47-80] | 90% [74-96] | 63% (17/27) | 96k / 70k | 0.099 | 1/29 |
| hint-line | 48% [31-66] | 69% [51-83] | 93% [78-98] | 65% (17/26) | 86k / 76k | 0.097 | n/a |
| hint-block | 48% [31-66] | 76% [58-88] | 90% [74-96] | 69% (18/26) | 90k / 72k | 0.098 | n/a |

Paired with grep:

| Arm | Acc@5 diff | McNemar | tokens diff | USD diff |
|---|---|---|---|---|
| graph | -0.04 [-0.14, 0.07] | 1.00 (2/1) | +30k [9k, 50k] | 0.000 [-0.011, 0.011] |
| graph-first | -0.14 [-0.32, 0.00] | 0.22 (5/1) | +9k [-17k, 30k] | -0.010 [-0.022, 0.000] |
| graph-lean | -0.11 [-0.25, 0.04] | 0.38 (4/1) | +5k [-14k, 21k] | +0.002 [-0.005, 0.010] |
| hint-line | -0.07 [-0.18, 0.00] | 0.50 (2/0) | -5k [-26k, 12k] | 0.000 [-0.008, 0.008] |
| hint-block | -0.04 [-0.11, 0.00] | 1.00 (1/0) | 0k [-24k, 22k] | +0.001 [-0.010, 0.011] |

Graph tools called across both variants: `monograph_query` only (50 calls in graph-first, 2 in graph-lean). No agent called `monograph_brief`, `monograph_context`, `monograph_impact` or any other tool of the 22.

## #888 context block

- **What it is:** behind `MONOMIND_HINT_CONTEXT=1`, after a hint line the pre-search and pre-bash hooks add one block. The block holds the node's line range and enclosing symbol, up to 3 non-test callers, 2 tests and 3 importers.
- **Edge filtering:** only edges with `confidence_score >= 0.5` count, and AMBIGUOUS calls never do. The block is cut at 600 characters.
- **Failure handling:** any graph error leaves the one-line hint. Tests are in `tests/hooks/monograph-hint-context.test.mjs`.
- **Hook latency** (`pre-search`, this repository's graph, 295 MB; 3 interleaved rounds of 20 calls under a throwaway `HOME`):

  | Handler | p50 | p95 |
  |---|---|---|
  | main checkout | 105-120 ms | 124-238 ms |
  | this branch, off | 108-119 ms | 114-242 ms |
  | this branch, on | 108-116 ms | 154-701 ms |

  The block's own queries take 6 to 68 ms in process. The highest was `openDb`, which has 127 callers. The p95 spikes with the block on came from those queries and machine load; p50 is unchanged.
- **Reach:** the block reached the model in 25/30 (full) and 27/29 (title) hint-block trials.

## Limits

- **Small n.** n=30 tasks with 1 rep, so an effect under about 15 points of Acc@5 cannot be resolved. The intervals above are the honest statement.
- **One repository, one model.** All tasks come from this TypeScript monorepo, and all trials ran on one model (`claude-sonnet-5-5`) at medium effort.
- **Easy tasks.** These issues are detailed and name behaviour, error strings and tools, so a median of 5 native tool calls (10th to 90th percentile: 2 to 10) found the file. This is the setting where #723 also saw no graph use. Harder tasks (cross-package impact, "who calls this") might differ and were not measured.
- **The graph built the function-level gold** (innermost nodes touched by the diff), so function scores partly depend on the graph being right.
- **The title-only run is missing 6 trials** (budget stop); pairs drop those tasks.
- **Not done:** offline Loc-Bench or ContextBench subsets and a read-only explorer agent recipe (#892 work items 1 and 4).

## Spend

| Run | Trials | USD |
|---|---|---|
| Haiku isolation probe | 1 | 0.001 |
| Pilot (3 tasks x 4 arms, full text; kept in the full ledger) | 12 | 0.89 |
| Full text, remaining | 168 | 13.96 |
| Title only | 174 | 16.77 |
| **Total** | **355** | **31.62** |

Trial directories, for cleaning the entries Claude Code adds to `~/.claude.json` and the empty directories it leaves under `~/.claude/projects` and `~/.claude/session-env`: `/private/var/tmp/mm-892/loc/trials/<task>-<arm>-1` for every task and arm in the ledgers, plus `/private/var/tmp/mm-892/loc/trials/probe`.
