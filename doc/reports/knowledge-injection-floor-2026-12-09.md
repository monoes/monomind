# Second Brain per-prompt excerpts: relevance floors and abstention (#900, offline half)

Date: 9 December 2026, real-model calibration 10 December. Base `1920acc28`. Offline only: the local embedding model ran, no paid model did, and the task-outcome comparison against memory off is left for later (see the end).

## What changed

The prompt hook puts an excerpt in front of the model only when the evidence that found it clears a floor; otherwise it injects nothing.

| Path | Evidence judged | Floor | Where |
|---|---|---|---|
| Warm endpoint, hit found by vectors | unblended cosine (usage feedback cannot raise it; no project boost) | 0.79 | `INJECTION_FLOORS.semantic` in [`memory-bridge-fusion.ts`](../../packages/@monomind/cli/src/memory/memory-bridge-fusion.ts) |
| Warm endpoint, hit found by words alone | IDF-weighted query coverage, whole words | 0.81 | `INJECTION_FLOORS.keyword`, same file |
| Keyword fallback (no dashboard answers) | IDF-weighted coverage of the prompt's substantive words, whole stemmed words | 0.70 | `SB_FALLBACK_FLOOR` in [`route-handler.cjs`](../../.claude/helpers/handlers/route-handler.cjs) |

- The hook asks the endpoint to abstain (`abstain: true`). The endpoint then serves only hits that clear their floor, leaves knowledge-graph triplets out (their scores are on no calibrated scale), and counts only served hits as used. A `relevanceFloor` in `.monomind/second-brain.json` replaces both endpoint floors and the fallback floor. It used to set one score floor, so a project that set it to loosen semantic hits now loosens keyword-only hits as well.
- The fallback used to score the share of prompt words found anywhere in a chunk, as substrings. A few common words lifted the best chunk to 1.0. It now scores absolute coverage, so the best chunk of a weak match stays low. Session restore still uses the old scoring.
- Text from `CLAUDE.md` and `CLAUDE.local.md` is never injected: Claude Code already loads both into the session.
- An excerpt is injected once per session. The record of what was shown is bounded: 20 sessions, 200 excerpts each, in `.monomind/metrics/second-brain-seen.json`. After `/compact` the excerpt has left the context but is still not shown again.
- A runner-up excerpt rides along only when it ties the top one (within 0.03) on the same kind of evidence.
- The budget is unchanged: one excerpt of at most 160 characters by default, up to `injectionLimit` on ties. An injection costs about 140 to 150 tokens, most of them the fixed wrapper (delimiters, the quoted-material notice, the lookup line) rather than the excerpt.
- Memory-off holdout: `MONOMIND_SECOND_BRAIN=off` turns injection off. `"holdout": <share>` in `second-brain.json` holds out that share of sessions, chosen by a hash of the session id, so a session stays in one arm. A held-out session runs the same search, injects nothing and prints nothing.
- Each line of `.monomind/metrics/second-brain.jsonl` now records `arm` (`on` or `off`) and `tokens` (tokens of the block that reached the prompt, as characters / 4). A held-out session's line adds `heldTokens`, the tokens it would have injected, and `deduped` counts excerpts left out because the session already had them. Only counts are logged, never prompt text.

## Offline set

The #893 gate corpus: 30 one-chunk documents and 30 answerable questions, with every fifth document stored without vectors. Two sets of unanswerable questions run against it:

- **Off-topic** (8, existing): HR questions with no words in common with the corpus.
- **Near miss** (26, new in `questions.json` as `nearMiss`): questions in the corpus's own words whose answer no document holds, such as "how do I run the root tests in watch mode".

Every set is split into dev and test by a hash of each question's id. Floors are chosen on dev. Each prompt goes through the real hook, in its own session, on three paths: the warm endpoint with `gte-modernbert-base` q8 (`semantic`), the same endpoint with no embedding model (`keyword`), and the hook's fallback over the same documents written as `chunks.jsonl` (`fallback`).

**Calibration rule.** The floor is the lowest value, rounded up to 0.01, that no dev question without an answer reached. The best dev near miss reached cosine 0.782 with the real model ("does monograph_impact draw the blast radius as a picture"), so the vector floor is 0.79. On the keyword path the best dev near miss reached coverage 0.808, so its floor is 0.81. On the fallback the best dev near miss reached 0.69, so its floor is 0.70. The fallback's real corpus is different: README, CHANGELOG, `doc/*.md` and graph summaries, with the CLAUDE files skipped, and many more chunks. Coverage weights depend on how many chunks hold each word, so its 0.70 carries over by the same rule, not by a measurement on that corpus.

**The real model scores near misses as high as answers.** Over the top document hit of each prompt, the cosine of a right answer beats that of a question without an answer in 65% of pairs (AUC 0.652). On dev, the two best near misses (0.776 and 0.782) score above every dev answer, the best of which is 0.769. A floor that keeps the dev near misses out therefore keeps almost every vector hit out. Without the model the floor would have stayed 0.60, which on this set lets 19 of 26 near misses through.

## Results

`right` counts answerable questions whose first injected excerpt came from the relevant document. `wrong` is an answerable question that got an excerpt from another document. Tokens are over all 64 prompts. The semantic rows use the real model; the other paths use no model.

| Path | | Off-topic injected, dev / test | Near misses injected, dev / test | Answerable right, dev / test | Wrong | Tokens per prompt |
|---|---|---|---|---|---|---|
| semantic | before | 0/5 / 0/3 | 12/14 / 8/12 | 16/20 / 7/10 | 1 | 96.5 |
| | after | 0/5 / 0/3 | 0/14 / 0/12 | 1/20 / 2/10 | 0 | 6.3 |
| keyword | before | 0/5 / 0/3 | 10/14 / 4/12 | 11/20 / 8/10 | 0 | 77.6 |
| | after | 0/5 / 0/3 | 0/14 / 0/12 | 3/20 / 1/10 | 0 | 9.5 |
| fallback | before | 0/5 / 0/3 | 5/14 / 2/12 | 8/20 / 6/10 | 0 | 51.4 |
| | after | 0/5 / 0/3 | 0/14 / 0/12 | 4/20 / 4/10 | 0 | 19.1 |

- **The off-topic set already got nothing on every path before this change**; #895's absolute keyword coverage did that. What moved is near misses: 20 of 26 to 0 on the semantic path, 14 to 0 on the keyword endpoint, 7 to 0 on the fallback.
- **Recall loss.** Semantic path: right excerpts went from 23 of 30 to 3 of 30. Two of the three are keyword-only hits with full coverage; one vector hit clears 0.79 ("how many background workers do the hooks have", cosine 0.820). Keyword endpoint: 19 to 4 of 30. Fallback: 14 to 8 of 30. Per-prompt injection is close to off by default on this set: no floor on these scores keeps the dev near misses out and still lets most answers in. Near misses and answers are about the same topic and share their words; what tells them apart is whether the text answers, and neither cosine nor coverage measures that.
- **Fused score.** The rank formula (0.6 × cosine + 0.4 × coverage) separates a little better (AUC 0.736). By the same rule its floor would be 0.74, keeping 6 of 30 answers, against 3 of 30 for cosine. It is not shipped: it is the change to make if per-prompt injection should stay on at all before a reader-level score exists.
- With one prompt moving a test cell by 8 to 10 points, these are counts, not rates.
- In the gate, semantic regression bounds run with the stand-in embedder only (2 of 30 right, no near misses). The real-model numbers above come from `MONOMIND_RETRIEVAL_GATE_MODEL=real`.

The gate is [`knowledge-injection-gate.test.ts`](../../packages/@monomind/cli/src/__tests__/knowledge-injection-gate.test.ts). It requires that off-topic questions get nothing on every path and split. Near-miss leaks and answerable recall are held to regression bounds a little under these numbers. It also checks once-per-session injection, the holdout, the instruction-file rule and the floor override, through the real hook and endpoint.

## Hook latency

Measured in-process through the gate's hook driver, 64 prompts per path, with old and new hook files against the same endpoint, two interleaved runs each with the stand-in embedder on a loaded machine (load average about 5.8):

| Path | old p50 / p95 ms | new p50 / p95 ms |
|---|---|---|
| semantic | 13.5 / 19.4, 22.0 / 40.8 | 15.4 / 23.5, 15.0 / 23.2 |
| keyword | 7.1 / 8.8, 10.7 / 13.1 | 7.2 / 9.4, 10.2 / 17.7 |
| fallback | 3.5 / 4.1, 4.8 / 5.5 | 4.3 / 4.7, 3.9 / 4.5 |

With the real model the semantic path took 57 / 90 ms before and 41 / 61 ms after (one run each; less to print and format when nothing clears). The run-to-run spread is larger than any difference between the two. Loading `knowledge-gate.cjs` took 0.6 ms. Reading and writing the record of shown excerpts took 1.0 ms per prompt with the record full.

## Left for later

1. **Recalibrate on a larger set.** The rerun with the real model (it reads weights already on disk; `node bin/cli.js doc eval --provision-model` from `packages/@monomind/cli` fetches them):

   ```bash
   MONOMIND_RETRIEVAL_GATE_MODEL=real MONOMIND_RETRIEVAL_GATE_OUT=<dir> pnpm exec vitest run src/__tests__/knowledge-injection-gate.test.ts
   ```

   `<dir>/injection.json` lists each prompt's hits with their cosine and coverage. Thirty documents and 14 dev near misses are a small basis for a product default.
2. **Near misses on the semantic path.** Telling "about the same topic" from "answers the question" needs a score that reads the text, such as the cross-encoder the issue names. The endpoint skips it under the hook's deadline, and its weights are not fetched by default either. Calibrating a floor on its score is open.
3. **The paid half of #900.** Run sessions with `"holdout": 0.5` and compare the arms on `tokens` and `heldTokens`, on how often an injected excerpt is used, and on task outcome. No paid model or A/B was run here. Defaults should follow that result.
