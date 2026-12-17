# Graph citations in knowledge search (#907) and the brief ranking (#890): results rerun

Date: 17 December 2026. Product code at `54bcaf14c`. **No product default was changed.** Everything below was run locally with no paid calls: the embedding model is the shipped `gte-modernbert-base` q8, on CPU, from files fetched once into a scratch directory. `HOME`, the XDG directories and `TMPDIR` were under that directory.

## Result

| Question | Answer |
|---|---|
| Do cited chunks help multi-hop questions? | Yes, when the search includes the graph: held-out, every needed document in the top 10 for 40% of questions instead of 21% (13 questions better, 4 worse, p=0.049). Under default routing only 4 of the 48 held-out questions reach the graph, so the whole-set change is 25% to 27%, one question. |
| Do correct citations cost anything on the golden set? | Not measurably: MRR@10 0.343 against 0.344 on test, 0.333 against 0.340 on dev (6 better, 9 worse, p=0.19). |
| What do wrong citations cost? | A measurable loss on dev when the graph is searched: MRR@10 0.328 against 0.340 and the share of questions with the answer on the page 0.457 against 0.505 (p=0.0007 and p=0.012). The 8 relation lines per answer and the kept first half of the page limit it; they do not remove it. |
| Does the brief's calls ranking (a1a04f156) improve entry points? | Not shown. On this repository's current graph it changes nothing on the 13 development questions and, on the 28 held-out ones, ranked 1 question better and 5 worse (recall@5 0.500 to 0.464, p=0.22); with the looser substring measure 2 better and 3 worse (p=1.0). |

Two of these differ from the closing comment on #907 (44% against 13%; 25% to 29% under default routing). The rerun above gives 40% against 21%, and 25% to 27%. The harness and corpus are deterministic by hash, so the gap is most likely a different embedder build or an earlier code state; it was not chased.

## Graph citations on the multi-hop set

Generated company: 74 documents, 75 graph edges (about a third of the stated facts have none, one in ten cites the wrong document), 96 questions that each need two or three documents, split by hash into 48 development and 48 held-out. Harness: [`multihop.ab.ts`](../../packages/@monomind/cli/src/__tests__/retrieval-ab/multihop.ab.ts). "kg" searches `chunks` and `kg`; "routed" is the default routing, under which the query router decides whether the graph is searched at all. The baseline is the same graph with no fact citing a chunk, what shipped before.

Held-out (`MONOMIND_AB_SPLIT=test`), 4 of 48 questions routed to the graph:

| run | all needed docs in top 5 | in top 10 | recall@10 | answer text shown | tokens | relation tokens | added excerpts | unanswerable docs shown | all@10 better/worse | p |
|---|---|---|---|---|---|---|---|---|---|---|
| routed, no citations | 0.083 | 0.250 | 0.628 | 0.417 | 1105 | 0 | 0.00 | 21 | | |
| routed, shipped | 0.083 | 0.271 | 0.639 | 0.438 | 1122 | 7 | 0.13 | 21 | 1/0 | 1.00 |
| kg, no citations | 0.083 | 0.208 | 0.594 | 0.375 | 1009 | 0 | 0.00 | 17 | | |
| kg, shipped | 0.083 | 0.396 | 0.701 | 0.521 | 1188 | 123 | 2.65 | 21 | 13/4 | 0.049 |

Development (default split), 8 of 48 routed to the graph:

| run | in top 5 | in top 10 | recall@10 | answer shown | tokens | relation tokens | all@10 better/worse | p |
|---|---|---|---|---|---|---|---|---|
| routed, no citations | 0.063 | 0.208 | 0.583 | 0.333 | 1095 | 0 | | |
| routed, shipped | 0.104 | 0.250 | 0.615 | 0.375 | 1130 | 15 | 2/0 | 0.50 |
| kg, no citations | 0.063 | 0.146 | 0.552 | 0.313 | 1015 | 0 | | |
| kg, shipped | 0.104 | 0.354 | 0.656 | 0.458 | 1189 | 115 | 12/2 | 0.013 |

The cost is about 180 tokens an answer (+18%) when the graph is searched, of which 115 to 123 are relation lines (cap: 8 lines of 200 characters). For the 8 unanswerable questions, a search that includes the graph shows 21 documents in all instead of 17, the same as the default routing shows with or without citations. Paired p-values are sign-flip randomisation tests.

## Golden set over a populated graph

The `doc eval` golden documents (150 targets, 150 distractors, 1075 chunks, 261 questions: 186 dev, 75 test) with a graph of 1589 nodes and 1082 edges made from the names that share a sentence, recorded as if stated. "own" cites the chunk each fact came from; "arbitrary" cites another chunk, the worst an extractor can do. Harness: [`golden-graph.ab.ts`](../../packages/@monomind/cli/src/__tests__/retrieval-ab/golden-graph.ab.ts).

| split | run | MRR@10 | R@5 | answer on page (top 10) | tokens | MRR better/worse | p |
|---|---|---|---|---|---|---|---|
| dev (186) | routed, no citations | 0.345 | 0.478 | 0.538 | 2171 | | |
| | routed, own | 0.345 | 0.478 | 0.538 | 2180 | 0/0 | 1.00 |
| | kg, no citations | 0.340 | 0.468 | 0.505 | 1857 | | |
| | kg, own | 0.333 | 0.457 | 0.489 | 2157 | 6/9 | 0.19 |
| | kg, arbitrary | 0.328 | 0.446 | 0.457 | 2141 | 1/12 | 0.0007 |
| test (75) | routed, no citations | 0.352 | 0.480 | 0.560 | 2135 | | |
| | routed, own | 0.354 | 0.480 | 0.573 | 2167 | 1/0 | 1.00 |
| | kg, no citations | 0.344 | 0.480 | 0.507 | 1827 | | |
| | kg, own | 0.343 | 0.467 | 0.507 | 2138 | 3/4 | 0.83 |
| | kg, arbitrary | 0.335 | 0.453 | 0.467 | 2127 | 0/4 | 0.13 |

The tokens column also shows that a graph-including search returns more text with citations (about +300 tokens) because cited excerpts join the page.

## The guard in CI

Neither harness runs in CI (`*.ab.ts`; they need the model and take minutes). What was lost to citations on the golden set is the search's own first results, so [`graph-source-fusion-keep.test.ts`](../../packages/@monomind/cli/src/__tests__/graph-source-fusion-keep.test.ts) fuses a page in which every fact cites a far-down or missing chunk, with weights large enough to sort first, and asserts that the first five of ten documents keep their places under the shipped `SOURCE_FUSION`. It fails with `keepShare: 0` (checked by setting it), as does the existing `graph-source-fusion.test.ts` lift test.

## The brief ranking (#890, a1a04f156)

`monograph_brief` without embeddings fuses the search order (RRF) with a rank of which candidates the other candidates call, at weight 0.05 (`brief-rank.ts`). The commit message carried no held-out measurement. [`eval-brief-live.test.ts`](../../packages/@monomind/monograph/src/__tests__/search/eval-brief-live.test.ts) runs the real `getMonographBrief` over this repository's graph with and without that ranking on the `natural` (13, the development questions) and `natural-heldout` (28) cases of [`gold.json`](../../packages/@monomind/monograph/eval/gold.json), five entry points, symbol-or-basename match.

| split | questions | recall@5 before | after | MRR before | after | better | worse | sign test p |
|---|---|---|---|---|---|---|---|---|
| natural (dev) | 13 | 0.462 | 0.462 | 0.301 | 0.301 | 0 | 0 | 1.00 |
| natural-heldout | 28 | 0.500 | 0.464 | 0.315 | 0.283 | 1 | 5 | 0.22 |
| natural-heldout, substring match | 28 | 0.571 | 0.571 | 0.433 | 0.438 | 2 | 3 | 1.00 |

Held-out questions whose rank changed (exact match): "approximate nearest neighbour index for vectors" 1 to 2; "read the frontmatter of agent markdown files" 5 to 2; "resolve imports between files" 2 to 3; "find api routes and handlers" 5 to not found; "keep track of what the last build produced" 2 to 3; "watch files and rebuild when they change" 2 to 3.

The graph here is today's, not the one the commit was measured on, so this does not prove the commit's gain was absent then. It does show that the ranking has no demonstrated benefit now. 

Rerun on the repository at `3cf1f1df1` (graph from `buildAsync` with `codeOnly`, same harness and command, all 67 questions of `gold.json`): the ranking changed the rank of 2 questions on the exact measure and 4 on the substring measure, and of no other.

| measure | split | recall@5 before | after | MRR before | after | better | worse |
|---|---|---|---|---|---|---|---|
| exact | natural (13) | 0.462 | 0.462 | 0.276 | 0.263 | 0 | 1 |
| exact | natural-heldout (28) | 0.464 | 0.464 | 0.264 | 0.263 | 0 | 1 |
| substring | natural (13) | 0.615 | 0.615 | 0.455 | 0.455 | 0 | 0 |
| substring | natural-heldout (28) | 0.607 | 0.643 | 0.402 | 0.414 | 2 | 2 |

The exact, agent, ambiguous and doc questions are unchanged (single names keep their order; the rest have no calls among their candidates). Held-out, over the two graphs (the first run above, then this one): exact 1 better and 5 worse, then 0 and 1; substring 2 better and 3 worse, then 2 and 2. The sign tests have 1 to 6 discordant questions, so they cannot tell a small gain from a small loss.

Decision: **kept**. The numbers do not show the ranking to be better, but they do not show it to be worse either (no p below 0.2 in any run, and the point estimates move with the graph's build), so the condition for reverting it was not met. It costs about one indexed query per candidate and is off when embeddings are present. A revert would remove `brief-rank.ts` and its tests. A decision between keeping and reverting needs more held-out questions than these 41.

### Not shipped from #890

The issue also asks for a task-personalised structural rank from mentioned identifiers and edited files (Aider's repo map). **That was not built.** Only the calls-among-candidates rank above exists, and it is off when embeddings are present, because the same fusion ranked worse there. Damping of callee edges is a fixed weight (0.2), not tied to repository size.

## Reproduce

From `packages/@monomind/cli`, with `MONOMIND_AB_DIR` a scratch directory (the model is 154 MB):

```bash
export MONOMIND_AB_DIR=/var/tmp/<dir>
run() { pnpm exec vitest run -c src/__tests__/retrieval-ab/vitest.ab.config.ts "$1"; }
MONOMIND_AB_PROVISION_EMBEDDERS=gte run provision.ab           # downloads the model once
run multihop.ab                                                # dev split, about 5 seconds
MONOMIND_AB_SPLIT=test run multihop.ab                         # held out
run golden-graph.ab                                            # dev split, about 8 minutes on first run
MONOMIND_AB_SPLIT=test run golden-graph.ab                     # held out (vectors cached: under a minute)
```

The brief ranking, from `packages/@monomind/monograph`, with a graph built from the repository root (`buildAsync` writes `.monomind/monograph.db`):

```bash
MONOGRAPH_EVAL_DB=<repo>/.monomind/monograph.db MONOGRAPH_EVAL_OUT=/tmp/brief-rank.json \
  pnpm exec vitest run eval-brief-live
MONOGRAPH_EVAL_MATCH=substring ...                             # the looser measure
```

`retrieval-ab/env.ts` read `/proc/self/status`, which does not exist on macOS, and the first model load failed there with the product falling back to keyword search; it now reports the current size when there is no procfs.
