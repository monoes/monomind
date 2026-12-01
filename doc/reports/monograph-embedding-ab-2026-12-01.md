# Monograph search: code-capable embedding models and code bodies against arctic-embed-xs (#887)

Date: 1 December 2026. Product code at `14af62f76`; corpus: this repository at `98661f25f`, the commit the accuracy gate pins. **No product default or product code was changed.**

## Result

| Question | Recommendation | Why (held-out unless said) |
|---|---|---|
| Default model | **Keep arctic-embed-xs** | No candidate gained on the 28 held-out natural questions with p<0.05. The best, CodeRankEmbed with body vectors, gained +0.035 MRR@10 (7 wins, 6 losses, p=0.52). Potion, LateOn and Gemma ranked these questions lower than arctic. |
| Body vectors with arctic | Do not add | +0.023 natural (1 win, 2 losses) and 0.000 docstring at the shipped weight, for about ten times the embedding time. |
| A code model with body vectors | Do not ship it yet; worth one follow-up | CodeRankEmbed int8 with each symbol's first body chunk is far better at finding a function from a description (docstring MRR 0.205 to 0.507, 87 wins, 6 losses, p<0.001). That split is a proxy that suits such models, and the gain did not show on ordinary questions. |
| Reranker | Not measured | The issue rules out a default-on generic one. |

Two findings matter beyond the model choice. Both are decisions for a person; nothing was changed.

1. **The agent split cannot be answered on the graph the accuracy gate builds.** A default build has no `Agent` or `Skill` nodes (they need `--tool-assets`), so only 1 of the 6 agent questions has any matching node there, and what matches it are documents and a variable named `security`, not an agent. The acceptance criterion names this split. The questions are asked again below on a build with tool assets.
2. **With the shipped model, some kinds of question rank worse than with no model at all.** On the 150 held-out docstring questions keyword search scored 0.304 against 0.205 for the shipped hybrid (p=0.001), and on the tool-asset agent questions 0.542 against 0.271 (6 questions, p=0.38). On the natural questions the model clearly helps (0.465 against 0.302, p=0.005).

## Candidates

All were run locally on CPU from files pinned by revision in [`models.ts`](../../packages/@monomind/monograph/__tests__/embedding-ab/models.ts). Licences are from each repository's Hugging Face metadata, except where noted. Download is the files one configuration needs, in MB (10^6 bytes).

| Key | Repository and weights | Dimensions | Licence | Download |
|---|---|---|---|---|
| arctic (shipped) | `Snowflake/snowflake-arctic-embed-xs`, fp32 | 384 | Apache-2.0 in the README; **the metadata has no licence field** | 91 |
| potion | `minishlab/potion-code-16M-v2`, static, float16 | 256 | MIT | 34 |
| lateon | `lightonai/LateOn-Code-edge`, int8 | 48 per token | Apache-2.0 | 21 |
| coderank | `mrsladoje/CodeRankEmbed-onnx-int8` | 768 | MIT (upstream `nomic-ai/CodeRankEmbed`: MIT) | 140 |
| gemma | `onnx-community/embeddinggemma-2-ONNX`, q4, text encoder only | 768 (also cut to 256) | Apache-2.0 | 207 |

- `nomic-ai/CodeRankEmbed` publishes no ONNX file. The int8 export used is a third party's (its card says it quantizes with a reduced range, to be correct on CPUs without VNNI). Against another author's fp32 export, the cosine of the two vectors of one text had median 0.958 on 200 summaries and 0.930 on 128 body chunks: the int8 vectors differ noticeably, and **retrieval with fp32 was not measured**. A product would need an export of its own.
- All candidates load with the pinned `@huggingface/transformers` 4.3.2, except potion, whose repository has only safetensors: the harness computes it in JavaScript, and its margins on eight sanity pairs matched the `model2vec` library to three decimals.
- LateOn-Code is a late-interaction model: one vector per token, compared by MaxSim. The harness scans every token vector in JavaScript.

## Method

The harness is [`embedding-ab/`](../../packages/@monomind/monograph/__tests__/embedding-ab/vitest.ab.config.ts); commands are in the header of that config, and no test run includes it. `HOME`, the XDG directories and `TMPDIR` were under a scratch directory; no real graph was read or rebuilt. One model job ran at a time with four intra-op threads, except for a few seconds during LateOn's held-out ranking, when a second job was started by mistake and stopped.

**Corpus.** The pinned commit, built from scratch: 35,449 summaries (the text the product embeds, cut at 400 characters) and 38,795 body chunks (the chunks #886 indexes for keyword search, at most 1,600 characters), of which 29,401 are a symbol's first chunk.

**Configurations.** A variant is a model, pooling, query prompt, vector length, way of using bodies, and semantic weight:

- `S`: summaries only (shipped).
- `S+B1`, `S+B`: a node scores as the best of its summary vector and its first, or any, body chunk vector.
- `S|B`: the summary ranking and the body ranking fused by rank.
- `w1`, `w2` (shipped), `w3`, `w5`: the semantic ranking's weight against keyword search for questions.

Gemma embedded first body chunks only. This was decided on dev, where first chunks and all chunks differed by at most 0.009 for the other models.

**Splits.** Only the two dev splits were looked at while choosing.

| Split | Questions | Source | Use |
|---|---|---|---|
| natural dev | 13 | `gold.json`, kind `natural` | tuning (also what #886 developed on) |
| docstring dev | 150 | made by the harness | tuning |
| natural | 28 | `gold.json`, `natural-heldout` | held out; #886 reported numbers on it |
| agent | 6 | `gold.json` | held out; reported by earlier work; see finding 1 |
| agent-tools | 6 (5 answerable) | the agent questions on a tool-asset build | held out; **added after the first test run**, same fixed configurations |
| docstring | 150 | made by the harness | held out; new here |
| cross-plain | 9 | `gold-cross.json`, `plain` | held out; #886 reported numbers on it |
| exact, cross-exact, ambiguous, doc | 12, 8, 4, 4 | gold files | guards |

`gold-monote.json` (needs another repository) and `gold-fixture.json` (a toy corpus) were not used.

**Docstring split.** 300 functions, methods and classes from `packages/*/src` with a descriptive leading comment that does not spell their name, chosen by a hash of their id. The comment is blanked in a second copy of the corpus, and its first sentence is the question; only that node counts. It gives statistical power the gold splits lack, but it is a proxy: the author's own sentence uses the code's vocabulary, and "docstring to function" is close to what the code models were trained on.

**Choosing.** Written down before any candidate was ranked: take the variant with the best mean of fused MRR@10 on natural dev and docstring dev; within 0.005 of it, prefer fewer vectors, then the shipped weight, then the documented pooling and prompt. A default change would be supported only if the chosen configuration (1) gained on natural with p<0.05, (2) gained on agent, (3) lost nothing on exact, and (4) embedded this repository within the product's 30-minute background cap with a query under 100 ms. All five choices were committed (`4e6a1e9b0`) before any test ranking.

**Checks.** Each encoder ranked the right snippet first for at least 6 of 8 plain questions (potion 6, arctic 7, the others 8). The harness copies two private rules (the fusion weight and the gold matching rule); every run asserts that the copies rank as the shipped code does at the shipped weight. The keyword and shipped-arctic dev scores equal those #886 recorded (0.365 and 0.523 MRR). The held-out keyword and shipped-arctic scores on the natural (0.302, 0.465) and cross-plain questions (0.181, 0.266) equal #886's too. The product's own embedder, `embedPending` and shipped search ranked all 84 gold questions of the audit graph exactly as the harness's summaries-only ranking did.

p values are two-sided paired randomisation tests, **uncorrected** for the many comparisons below.

## Dev results

Fused search, MRR@10 / R@10. "Shipped way" is summaries only at weight 2 with the documented pooling and prompt.

| Model | Shipped way: objective | natural | docstring | Chosen variant: objective | natural | docstring |
|---|---|---|---|---|---|---|
| keyword only | 0.332 | 0.365 / 0.615 | 0.298 / 0.513 | | | |
| arctic | 0.364 | 0.523 / 0.692 | 0.206 / 0.467 | `S+B/w3` 0.407 | 0.565 / 0.692 | 0.248 / 0.553 |
| potion | 0.264 | 0.305 / 0.615 | 0.223 / 0.487 | `S+B1/w3` 0.320 | 0.315 / 0.615 | 0.326 / 0.633 |
| lateon | 0.408 | 0.596 / 0.692 | 0.220 / 0.540 | `S+B/w2` 0.482 | 0.583 / 0.692 | 0.381 / 0.700 |
| coderank | 0.383 | 0.515 / 0.615 | 0.252 / 0.520 | CLS, `S+B1/w2` 0.513 | 0.541 / 0.692 | 0.486 / 0.780 |
| gemma | 0.416 | 0.526 / 0.615 | 0.307 / 0.587 | code prompt, 768, `S+B1/w2` 0.496 | 0.526 / 0.615 | 0.467 / 0.760 |

Also on dev: CLS pooling (upstream's config) beat the mean pooling some CodeRankEmbed exports use; Gemma cut to 256 dimensions, with bodies at weight 2, lost 0.03 (search prompt) to 0.06 (code prompt) of objective against 768; fusing the two lanes by rank (`S|B`) was the worst way of using bodies for every model that had it.

## Held-out results

Fused search, MRR@10 / R@10. "Drop-in" swaps the model and nothing else. Exact questions scored 1.000 / 1.000 in every configuration.

| Configuration | natural (28) | agent-tools (6) | docstring (150) | cross-plain (9) | cross-exact (8) | ambiguous (4) | doc (4) |
|---|---|---|---|---|---|---|---|
| keyword only | 0.302 / 0.679 | 0.542 / 0.667 | 0.304 / 0.513 | 0.181 / 0.444 | 1.000 / 1.000 | 1.000 / 1.000 | 0.646 / 1.000 |
| arctic (shipped) | 0.465 / 0.714 | 0.271 / 0.500 | 0.205 / 0.467 | 0.266 / 0.444 | 1.000 / 1.000 | 0.833 / 1.000 | 1.000 / 1.000 |
| arctic S+B/w3 (chosen) | 0.466 / 0.679 | 0.269 / 0.500 | 0.193 / 0.493 | 0.275 / 0.444 | 1.000 / 1.000 | 0.833 / 1.000 | 1.000 / 1.000 |
| arctic S/w1 | 0.467 / 0.714 | 0.347 / 0.833 | 0.225 / 0.493 | 0.292 / 0.667 | 1.000 / 1.000 | 0.833 / 1.000 | 1.000 / 1.000 |
| potion drop-in | 0.369 / 0.679 | 0.440 / 0.667 | 0.233 / 0.473 | 0.282 / 0.556 | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |
| potion S+B1/w3 (chosen) | 0.356 / 0.714 | 0.444 / 0.667 | 0.295 / 0.593 | 0.269 / 0.444 | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |
| potion S/w1 | 0.374 / 0.714 | 0.563 / 0.833 | 0.239 / 0.500 | 0.266 / 0.444 | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |
| lateon drop-in | 0.414 / 0.643 | 0.306 / 0.500 | 0.245 / 0.513 | 0.262 / 0.444 | 1.000 / 1.000 | 0.813 / 1.000 | 0.875 / 1.000 |
| lateon S+B/w2 (chosen) | 0.422 / 0.750 | 0.306 / 0.500 | 0.369 / 0.667 | 0.263 / 0.444 | 1.000 / 1.000 | 0.813 / 1.000 | 0.875 / 1.000 |
| lateon S/w1 | 0.418 / 0.643 | 0.514 / 0.833 | 0.266 / 0.533 | 0.261 / 0.444 | 1.000 / 1.000 | 0.813 / 1.000 | 0.833 / 1.000 |
| coderank drop-in | 0.487 / 0.679 | 0.333 / 0.333 | 0.299 / 0.547 | 0.335 / 0.778 | 1.000 / 1.000 | 0.875 / 1.000 | 1.000 / 1.000 |
| coderank S+B1/w2 (chosen) | 0.501 / 0.714 | 0.333 / 0.333 | 0.507 / 0.747 | 0.339 / 0.889 | 1.000 / 1.000 | 0.833 / 1.000 | 1.000 / 1.000 |
| coderank S/w1 | 0.495 / 0.750 | 0.403 / 0.667 | 0.298 / 0.547 | 0.310 / 0.778 | 1.000 / 1.000 | 0.875 / 1.000 | 1.000 / 1.000 |
| gemma drop-in | 0.459 / 0.643 | 0.444 / 0.667 | 0.302 / 0.553 | 0.472 / 0.778 | 1.000 / 1.000 | 0.833 / 1.000 | 0.875 / 1.000 |
| gemma S+B1/w2 (chosen) | 0.438 / 0.607 | 0.325 / 0.667 | 0.474 / 0.727 | 0.516 / 0.778 | 1.000 / 1.000 | 0.800 / 1.000 | 0.875 / 1.000 |
| gemma S/w1 | 0.423 / 0.643 | 0.417 / 0.833 | 0.314 / 0.573 | 0.412 / 0.778 | 1.000 / 1.000 | 0.800 / 1.000 | 0.875 / 1.000 |
| gemma 256d S+B1/w3 | 0.448 / 0.643 | 0.333 / 0.500 | 0.437 / 0.727 | 0.370 / 0.778 | 1.000 / 1.000 | 0.800 / 1.000 | 1.000 / 1.000 |

Against the shipped ranking, fused MRR@10 delta (wins/losses, p):

| Configuration | natural | agent (audit graph) | agent-tools | docstring | cross-plain |
|---|---|---|---|---|---|
| keyword only | -0.163 (2/11, p=0.005) | +0.111 (1/0, p=1.000) | +0.271 (3/2, p=0.375) | +0.099 (46/19, p=0.001) | -0.085 (2/3, p=0.500) |
| arctic S+B/w3 (chosen) | +0.000 (1/4, p=1.000) | -0.022 (0/1, p=1.000) | -0.002 (0/1, p=1.000) | -0.012 (15/28, p=0.426) | +0.009 (1/0, p=1.000) |
| arctic S/w1 | +0.001 (4/3, p=1.000) | +0.111 (1/0, p=1.000) | +0.076 (2/0, p=0.500) | +0.020 (30/8, p=0.116) | +0.026 (2/0, p=0.500) |
| potion drop-in | -0.097 (4/7, p=0.067) | +0.028 (1/0, p=1.000) | +0.170 (2/0, p=0.500) | +0.028 (31/24, p=0.242) | +0.017 (3/1, p=0.750) |
| potion S+B1/w3 (chosen) | -0.110 (5/8, p=0.045) | +0.028 (1/0, p=1.000) | +0.174 (2/0, p=0.500) | +0.090 (52/19, p=0.001) | +0.003 (2/1, p=1.000) |
| potion S/w1 | -0.091 (3/7, p=0.053) | +0.028 (1/0, p=1.000) | +0.292 (3/0, p=0.250) | +0.034 (37/24, p=0.181) | +0.000 (2/2, p=1.000) |
| lateon drop-in | -0.052 (6/8, p=0.456) | +0.028 (1/0, p=1.000) | +0.035 (1/0, p=1.000) | +0.040 (41/23, p=0.058) | -0.004 (1/2, p=1.000) |
| lateon S+B/w2 (chosen) | -0.043 (6/8, p=0.525) | +0.028 (1/0, p=1.000) | +0.035 (1/0, p=1.000) | +0.163 (72/13, p<0.001) | -0.003 (2/2, p=1.000) |
| lateon S/w1 | -0.048 (4/7, p=0.374) | +0.028 (1/0, p=1.000) | +0.243 (3/0, p=0.250) | +0.061 (47/20, p=0.005) | -0.005 (2/2, p=1.000) |
| coderank drop-in | +0.022 (6/5, p=0.657) | -0.039 (0/1, p=1.000) | +0.063 (1/1, p=1.000) | +0.094 (48/17, p<0.001) | +0.069 (5/2, p=0.547) |
| coderank S+B1/w2 (chosen) | +0.035 (7/6, p=0.515) | -0.039 (0/1, p=1.000) | +0.063 (1/1, p=1.000) | +0.301 (87/6, p<0.001) | +0.073 (5/2, p=0.453) |
| coderank S/w1 | +0.030 (7/4, p=0.521) | -0.039 (0/1, p=1.000) | +0.132 (3/1, p=0.250) | +0.093 (52/22, p<0.001) | +0.044 (5/2, p=0.672) |
| gemma drop-in | -0.006 (5/7, p=0.930) | +0.000 (0/0, p=1.000) | +0.174 (2/0, p=0.500) | +0.097 (52/13, p<0.001) | +0.206 (4/1, p=0.125) |
| gemma S+B1/w2 (chosen) | -0.027 (4/8, p=0.560) | -0.022 (0/1, p=1.000) | +0.054 (2/2, p=0.875) | +0.268 (86/3, p<0.001) | +0.250 (4/3, p=0.250) |
| gemma S/w1 | -0.042 (4/9, p=0.389) | -0.014 (0/1, p=1.000) | +0.146 (3/1, p=0.625) | +0.109 (57/11, p<0.001) | +0.146 (4/3, p=0.391) |
| gemma 256d S+B1/w3 | -0.017 (5/7, p=0.755) | -0.032 (0/1, p=1.000) | +0.063 (1/1, p=1.000) | +0.231 (85/9, p<0.001) | +0.104 (4/2, p=0.406) |

The "agent (audit graph)" column is the pre-registered one and means nothing (finding 1): no agent is in that graph.

The semantic ranking alone, MRR@10 / R@10, for the model's own quality:

| Configuration | natural | docstring | cross-plain | exact |
|---|---|---|---|---|
| arctic (shipped) | 0.363 / 0.607 | 0.138 / 0.300 | 0.295 / 0.556 | 0.356 / 0.667 |
| arctic S+B/w3 (chosen) | 0.371 / 0.607 | 0.147 / 0.360 | 0.281 / 0.444 | 0.334 / 0.750 |
| arctic S/w1 | 0.363 / 0.607 | 0.138 / 0.300 | 0.295 / 0.556 | 0.356 / 0.667 |
| potion drop-in | 0.295 / 0.536 | 0.185 / 0.333 | 0.153 / 0.333 | 0.548 / 0.917 |
| potion S+B1/w3 (chosen) | 0.316 / 0.536 | 0.280 / 0.513 | 0.146 / 0.333 | 0.476 / 0.833 |
| potion S/w1 | 0.295 / 0.536 | 0.185 / 0.333 | 0.153 / 0.333 | 0.548 / 0.917 |
| lateon drop-in | 0.272 / 0.536 | 0.181 / 0.393 | 0.266 / 0.444 | 0.871 / 1.000 |
| lateon S+B/w2 (chosen) | 0.312 / 0.536 | 0.336 / 0.627 | 0.244 / 0.333 | 0.774 / 1.000 |
| lateon S/w1 | 0.272 / 0.536 | 0.181 / 0.393 | 0.266 / 0.444 | 0.871 / 1.000 |
| coderank drop-in | 0.420 / 0.571 | 0.242 / 0.447 | 0.294 / 0.556 | 0.747 / 1.000 |
| coderank S+B1/w2 (chosen) | 0.464 / 0.679 | 0.590 / 0.813 | 0.274 / 0.556 | 0.774 / 1.000 |
| coderank S/w1 | 0.420 / 0.571 | 0.242 / 0.447 | 0.294 / 0.556 | 0.747 / 1.000 |
| gemma drop-in | 0.344 / 0.607 | 0.239 / 0.433 | 0.334 / 0.778 | 0.667 / 1.000 |
| gemma S+B1/w2 (chosen) | 0.379 / 0.536 | 0.492 / 0.753 | 0.342 / 0.778 | 0.726 / 1.000 |
| gemma S/w1 | 0.411 / 0.500 | 0.256 / 0.493 | 0.351 / 0.778 | 0.705 / 1.000 |
| gemma 256d S+B1/w3 | 0.358 / 0.571 | 0.411 / 0.667 | 0.267 / 0.667 | 0.776 / 1.000 |

### What body vectors add

Same model, same weight (2), with and without body vectors; fused MRR@10 delta (wins/losses, p):

| Configuration | natural | agent-tools | docstring | cross-plain |
|---|---|---|---|---|
| arctic S+B1 | +0.023 (1/2, p=1.000) | +0.000 (0/0, p=1.000) | +0.000 (15/18, p=0.991) | +0.014 (1/1, p=1.000) |
| arctic S+B | +0.023 (1/2, p=1.000) | +0.000 (0/0, p=1.000) | -0.001 (14/19, p=0.936) | +0.014 (1/1, p=1.000) |
| potion S+B1 | +0.001 (2/1, p=1.000) | +0.000 (0/0, p=1.000) | +0.060 (37/14, p=0.001) | -0.014 (0/1, p=1.000) |
| potion S+B | +0.006 (1/0, p=1.000) | +0.000 (0/0, p=1.000) | +0.057 (35/15, p=0.001) | -0.014 (0/1, p=1.000) |
| lateon S+B1 | +0.008 (4/3, p=0.422) | +0.000 (0/0, p=1.000) | +0.125 (50/9, p<0.001) | +0.006 (1/1, p=1.000) |
| lateon S+B | +0.008 (4/3, p=0.422) | +0.000 (0/0, p=1.000) | +0.124 (50/9, p<0.001) | +0.001 (1/2, p=1.000) |
| coderank S+B1 | +0.013 (3/2, p=0.563) | +0.000 (0/0, p=1.000) | +0.208 (67/3, p<0.001) | +0.004 (2/1, p=1.000) |
| coderank S+B | +0.012 (3/3, p=0.656) | +0.000 (0/0, p=1.000) | +0.209 (66/4, p<0.001) | +0.000 (3/2, p=1.000) |
| gemma S+B1 | +0.000 (0/0, p=1.000) | -0.083 (0/1, p=1.000) | +0.149 (59/6, p<0.001) | +0.087 (1/1, p=1.000) |

- On the docstring questions body vectors help every model but arctic, from +0.06 (potion) to +0.21 (CodeRankEmbed). #886 likewise found no gain on its development split from embedding the start of each body with arctic.
- The first chunk is enough: all chunks added nothing measurable over it for any model that had both.
- On natural questions no model gained measurably from bodies.

### Verdict against the rule

| Chosen configuration | (1) natural, p<0.05 | (2) agent sign: gate's graph / tool assets | (3) exact kept | (4) 30 min and 100 ms |
|---|---|---|---|---|
| arctic `S+B/w3` | no (+0.000) | down / down | yes | yes (22 min, about 80 ms) |
| potion `S+B1/w3` | no (-0.110, p=0.045, a loss) | up / up | yes | yes (under 1 min, about 65 ms) |
| lateon `S+B/w2` | no (-0.043) | up / up | yes | no (7 min, but 3.8 s a query as scanned here) |
| coderank `S+B1/w2` | no (+0.035, p=0.52) | down / up | yes | no (37 min, about 100 ms) |
| gemma `S+B1/w2` | no (-0.027) | down / up | yes | no (90 min, about 150 ms) |

(4) uses the harness's times and the latency totals below. The product's embedding path is slower (see Cost); at the factor measured for summaries, arctic with all body chunks would exceed 30 minutes too (about 39).

No candidate passes (1), so **the default stays**. Read loosely ("wins on natural and agent"), CodeRankEmbed has higher point estimates on natural and agent-tools, but 7 against 6 natural questions and 1 against 1 agent questions is not a win, and on the agent split as the gate builds it, it scored lower.

## Cost

Machine: 24-thread AMD Ryzen AI 9 HX 470, shared with other work; 4 inference threads. CPU time counts all threads, including the runtime's spinning.

### Embedding

Times are totals for the 33,555 distinct summaries and 36,886 distinct body chunks of the two corpora, which is under 1% more than one repository. Per-text figures are wall / CPU ms.

| Model | Summary ms | Summaries, min | Body chunk ms | First chunks, min | All chunks, min | Peak RSS MB, summaries / bodies | Model's RSS MB | 1-min load |
|---|---|---|---|---|---|---|---|---|
| arctic | 3.5 / 14 | 2.0 | 33 / 132 | about 11 (from characters) | 20.2 | 815 / 1719 | 145 | 11 to 12 |
| potion | 0.03 / 0.04 | 0.02 | 0.34 / 0.34 | about 0.1 | 0.2 | 385 / 498 | 150 | about 9 |
| lateon | 0.9 / 3.5 | 0.5 | 10 / 40 | about 3.5 (from characters) | 6.2 | 439 / 1013 | 80 | about 10 |
| coderank | 8.8 / 34 | 4.9 | 95 / 362 (first chunks 69 / 265) | 31.6 | 58.3 | 943 / 3317 | 250 | 4.6 to 6.6 |
| gemma | 27 / 106 | 14.8 | first chunks 163 / 651 | 74.8 | not run | 2003 / 2480 (smaller batches for bodies) | 340 | 4.1 to 9.3 |

- The product's own path (`embedPending`: table order, batches of 32, nothing deduplicated) embedded the 35,449 summaries with arctic in 206 s wall, 823 CPU s, 856 MB peak, load 2.5 to 5.6: 1.75 times the harness's total wall time, although the load was lower. At the same factor CodeRankEmbed summaries would take about 9 minutes and Gemma's about 26. Bodies have no product path to measure.
- Peak RSS includes the test process (about 210 MB before a model loads).
- The graph build itself took 36 to 51 s and does not depend on the model.

### Database

The audit graph after `VACUUM`, in MB, with vectors added (one int8 value per dimension).

| Model | Graph | with summary vectors | and first-chunk vectors | and all chunk vectors |
|---|---|---|---|---|
| arctic | 272 | 292 | 310 | 315 |
| potion | 272 | 287 | 300 | 304 |
| lateon | 272 | 331 | 530 | 688 |
| coderank | 272 | 311 | 343 | 353 |
| gemma | 272 | 311 | 343 | not run |

### Query latency

Held-out run, ms, p50 / p95, 1-minute load 2.8 to 4.6. "Scan" is an exact scan of the stored vectors; "search" is keyword search plus ranking, filtering and fusion. The total adds the medians.

| Model | Embed the query | Scan summaries | Scan all body chunks | Search | Total, summaries only | Total with bodies |
|---|---|---|---|---|---|---|
| keyword only | - | - | - | 29 / 72 | 29 | - |
| arctic | 3.0 / 5.9 | 22 / 25 | 20 / 23 | 34 to 38 / 76 to 94 | 63 | 79 |
| potion | 0.0 / 0.1 | 16 / 18 | 16 / 20 | 33 to 35 / 74 to 85 | 51 | 65 |
| lateon | 0.8 / 1.8 | 453 / 1293 | 3329 / 9695 | 32 to 40 / 73 to 136 | 494 | 3800 |
| coderank | 8.8 / 17 | 36 / 41 | 31 / 37 | 32 to 35 / 74 to 82 | 80 | about 100 (first chunks only, their scan estimated by count) |
| gemma | 22 / 43 | 72 / 76 | 24 / 27 (first chunks) | 32 / 73 | 126 | 150 |

- LateOn's scan is plain JavaScript over 0.9 million (summaries) and 6.8 million (bodies) token vectors; a native or indexed MaxSim would be far faster, and was not built.
- Gemma's summary scan is about twice CodeRankEmbed's at the same size; its run also scanned 256-dimension cuts in the same process, which probably slowed the shared loop. Take its totals as an upper bound.
- Peak resident memory of the held-out ranking process: arctic 830 MB, potion 760, lateon 1310, coderank 1200, gemma 1320 (harness included; it holds all vectors of one corpus at a time).

## Limitations

- 13 natural dev and 28 natural test questions cannot resolve a gain of a few hundredths of MRR. The non-result on natural questions means "not shown", not "equal".
- One repository, mostly TypeScript, with long comments.
- The docstring split probably flatters the code-trained models.
- Measured through `searchGraphFused`, as the accuracy gate does; the neighbour expansion `monograph_query` adds (#890) and the relevance verdict of `suggest` and `brief` were not measured.
- Rankings with body vectors come from a harness replacement for `semanticSearch` that scans several vectors per node. The product stores one.
- Batches were sorted by length, and identical texts embedded once. `embedPending` does neither, so a product run costs more.
- Timings were taken on a loaded machine.

## What a switch would need

Not a model constant. For CodeRankEmbed with bodies: our own int8 export, checked against fp32; a table with more than one vector per node, and `embedPending` and `semanticSearch` over it; CLS pooling and the query prompt in the embedder; text-only handling if Gemma were chosen instead; a new value or rule for `SEMANTIC_RELEVANT_SIMILARITY` (0.55), which was set on arctic's cosines:

| Configuration | median similarity of the nearest node over the held-out questions | share of those questions at or above 0.55 |
|---|---|---|
| arctic (shipped) | 0.726 | 1.00 |
| potion drop-in | 0.610 | 0.72 |
| lateon drop-in | 0.657 | 1.00 |
| coderank drop-in | 0.546 | 0.48 |
| coderank S+B1/w2 (chosen) | 0.590 | 0.68 |

and the download of every install that already has arctic growing by the new model's size.

## Follow-ups worth filing

1. Build the accuracy gate's retrieval corpus with tool assets, or drop the agent cases from it.
2. A larger held-out set of ordinary questions (a few hundred, written without looking at the code's words). Without it neither a model nor the fusion weight can be decided. #908 reached the same conclusion for the knowledge base.
3. Then, if wanted: CodeRankEmbed int8 with first-chunk vectors as an opt-in, measured on that set and against fp32.
4. Fusion for descriptive and agent questions with arctic: weight 1 was no worse on natural and better on agent-tools and docstring, none of it significant.

## Reproduce

From `packages/@monomind/monograph` after `pnpm run build`, with `MONOMIND_AB_DIR` set to a scratch directory (about 4 GB), follow the header of `__tests__/embedding-ab/vitest.ab.config.ts`. Only `provision.ab` uses the network. A full run took about four and a half hours of model time on the machine above.
