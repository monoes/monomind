# Knowledge base: embedding model, reranker and chunk prefix A/B (#908)

Date: 29 November 2026. Product code at `39f07abb9`. **No product default was changed.**

## Result

| Question | Recommendation | Why (held-out unless said) |
|---|---|---|
| Embedding model | Keep `gte-modernbert-base` q8 | EmbeddingGemma 2 q4 ranks far better on its own (MRR 0.599 vs 0.353), but through the shipped pipeline the gain was +0.048 on test (p=0.013) and +0.009 on dev (p=0.58), and it answered one of three unanswerable test questions. Granite 97M is faster and no better. |
| Chunk prefix and boundaries | Keep | No variant beat the shipped one on MRR on either split; the shipped summary line scored above its shuffled placebo on both. |
| Reranker | Keep Ettin fp32 on 20 candidates | No alternative or pool size passed the bar set on dev. int8 Ettin does **not** reproduce fp32 scores. |

Two things found on the way matter more than any model swap here. Both are decisions for a person; neither was changed:

1. **The fusion's dense weight (0.6, from #895) limits quality on the golden-set documents.** At 0.9 the shipped model's pipeline went from 0.362 to 0.444 MRR on test (p=0.024; R@5 0.453 to 0.627, p=0.003), but the #893 gate's dev questions lost 0.05 MRR (2 of 20 questions).
2. **The reranker is not fetched by `monomind download-embeddings` or by `init`**; only `monomind doc eval --provision-model` provisions it (read from the code, not tried on an install). Against no reranker it added +0.136 MRR on dev (p<0.001) and +0.056 on test (p=0.17).

## Candidates

All Apache-2.0 according to their Hugging Face metadata, run locally on CPU, pinned by revision in [`models.ts`](../../packages/@monomind/cli/src/__tests__/retrieval-ab/models.ts). Download is the files one configuration needs, in MB (10^6 bytes).

| Key | Model and weights | Download |
|---|---|---|
| gte (shipped) | `Alibaba-NLP/gte-modernbert-base`, q8, 768d | 154 |
| granite | `ibm-granite/granite-embedding-97m-multilingual-r2`, uint8, 384d | 124 |
| gemma-q4 | `onnx-community/embeddinggemma-2-ONNX`, q4, text encoder only, 768d | 207 |
| gemma-q8 | same, q8 | 346 |
| ettin-fp32 (shipped) | `cross-encoder/ettin-reranker-32m-v1`, fp32 encoder and the JS head | 132 |
| ettin-int8 | same, `model_qint8_avx512_vnni` encoder, same head | 37 |
| rerank-mini | `christianengel/rerank-mini-32m`, fp32 | 132 |
| horizon-q8 | `Horizon-Labs/multilingual-reranker-small`, q8 | 303 |

EmbeddingGemma 2 needs its query and document prompts, and must be loaded without the vision and audio configs: the `feature-extraction` pipeline loads every encoder.

## Method

The harness is [`retrieval-ab/`](../../packages/@monomind/cli/src/__tests__/retrieval-ab/vitest.ab.config.ts), next to the #893 gate; commands are in the header of that config, and no test run includes it. It swaps a model or chunk variant under the shipped ingest and search code. One model job ran at a time, with 4 intra-op threads. `HOME`, the XDG directories and `TMPDIR` were under a scratch directory; no real store was opened.

- **#893 gate**: 30 documents, 30 questions (20 dev, 10 test by hash), 8 unanswerable questions (5 dev, 3 test) and 31 behaviour cases. Each document is one short chunk starting with its own heading, so **the shipped chunk prefix is never applied and the gate cannot measure chunking**. Its pipeline score was identical for every embedder (0.900 dev, 1.000 test).
- **Golden-set subset**: 150 target documents of the `doc eval` golden set plus 150 distractors from this repository's tracked Markdown (chosen by hash; corpus hash `132fe8d409b79a1b`), 1067 chunks, 261 questions (186 dev, 75 test).

`dense` is a model's own exact cosine ranking. `pipeline` is the shipped search (store query, floors, fusion, no reranker). The shipped floors are calibrated on gte's cosines, so for another model its cosines were mapped linearly onto that scale, using two medians from golden **dev** questions (unrelated pair, best relevant pair). "Drop-in" is the pipeline without that mapping. p values are two-sided paired randomisation tests, **uncorrected** for the many comparisons below.

### Choices fixed on dev before the test tables were produced

- Embedding: take gemma-q4 to test; drop granite. Recommend a switch only if the **pipeline** gains MRR on test with p<0.05, R@5 is not worse, and gate abstention and behaviour cases are unchanged.
- Chunking: keep the shipped one; every variant was equal or worse.
- Reranker: change only for a test gain with p<0.01 inside the prompt hook's latency budget. rerank-mini dropped; int8, larger pools, whole-chunk text and Horizon reported on test.
- Dense weight: grid 0.6 to 1.0, highest golden dev MRR (0.9 for all three models).

The test tables print every run, including those not carried forward. One test-split signal was visible before these choices were written: a column of an early dev table counted all 8 unanswerable questions, showing that Gemma answered one that was not in dev. It did not enter the choices.

## Embedding model

Golden-set subset, MRR@10 / R@5:

| Model | dense dev | dense test | pipeline dev | pipeline test | drop-in dev | drop-in test |
|---|---|---|---|---|---|---|
| gte | 0.400 / 0.608 | 0.353 / 0.520 | 0.342 / 0.489 | 0.362 / 0.453 | same | same |
| granite | 0.360 / 0.570 | 0.331 / 0.493 | 0.333 / 0.435 | 0.346 / 0.440 | 0.376 / 0.484 | 0.352 / 0.493 |
| gemma-q4 | 0.516 / 0.731 | 0.599 / 0.760 | 0.352 / 0.511 | 0.410 / 0.507 | 0.397 / 0.554 | 0.470 / 0.613 |
| gemma-q8 | 0.537 / 0.720 | 0.600 / 0.760 | 0.358 / 0.500 | 0.404 / 0.507 | 0.413 / 0.570 | 0.460 / 0.613 |

MRR against gte, same column:

| Model | dense dev | dense test | pipeline dev | pipeline test |
|---|---|---|---|---|
| granite | -0.040 (p=0.16) | -0.022 (p=0.66) | -0.010 (p=0.52) | -0.016 (p=0.32) |
| gemma-q4 | +0.116 (p=0.001) | +0.246 (p<0.001) | +0.009 (p=0.58) | +0.048 (p=0.013) |
| gemma-q8 | +0.137 (p<0.001) | +0.247 (p<0.001) | +0.015 (p=0.37) | +0.042 (p=0.023) |

"Drop-in" looks better than the calibrated pipeline for Gemma because its higher cosines pass the floors more easily; it is a looser floor, not a free gain.

#893 gate, dense MRR dev / test and unanswerable questions answered with nothing:

| Model | gate dense | abstained dev | abstained test | behaviour cases holding |
|---|---|---|---|---|
| gte | 0.917 / 1.000 | 5/5 | 3/3 | 25/31 |
| granite | 0.882 / 0.867 | 5/5 | 3/3 | 25/31 |
| gemma-q4 | 0.975 / 0.950 | 5/5 | **2/3** | 25/31 |
| gemma-q8 | 0.975 / 0.950 | 5/5 | **2/3** | 25/31 |

The 6 cases that do not hold are the known #899 excerpt cases, for every model.

Cost (golden ingest of 1067 chunks, about 2800 characters each):

| Model | CPU s per chunk | wall ms per chunk | query embed p50 / p95 ms | search p50 / p95 ms | RSS MB loaded / peak | database MB | 1-min load, start to end |
|---|---|---|---|---|---|---|---|
| gte | 1.45 | 364 | 10 / 13 | 32 / 42 | 401 / 1181 | 16.1 | 4.8 to 9.7 |
| granite | 0.59 | 147 | 5 / 8 | 24 / 34 | 554 / 1106 | 14.0 | 10.2 to 6.3 |
| gemma-q4 | 2.83 | 710 | 22 / 27 | 42 / 52 | 607 / 1157 | 16.2 | 6.5 to 4.7 |
| gemma-q8 | 2.67 | 670 | 51 / 58 | 71 / 80 | 532 / 1310 | 16.2 | 3.9 to 4.1 |

RSS includes the test process (about 140 MB before the model loads).

Switching to Gemma would also need: re-embedding every store; separate query and document prompts in the embedder interface; text-only loading; and recalibrating each cosine constant (search floors, assumed score of unembedded hits, dedup and rule thresholds). Only the search floors and fusion were mapped here.

## Fusion setting and floor (found on the way)

The dense weight is the vector score's share of the rank score. MRR@10 of the pipeline, dev / test:

| Dense weight | gte | granite | gemma-q4 |
|---|---|---|---|
| 0.6 (shipped) | 0.342 / 0.362 | 0.333 / 0.346 | 0.352 / 0.410 |
| 0.7 | 0.376 / 0.378 | 0.359 / 0.356 | 0.390 / 0.486 |
| 0.8 | 0.412 / 0.412 | 0.398 / 0.388 | 0.451 / 0.535 |
| 0.9 | 0.441 / 0.444 | 0.411 / 0.399 | 0.516 / 0.614 |
| 1.0 | 0.400 / 0.353 | 0.359 / 0.334 | 0.516 / 0.599 |

- gemma-q4 over gte, both at 0.9: +0.075 dev (p=0.009), +0.170 test (p<0.001). Gemma's advantage reaches the pipeline only with this change. It still answers the same unanswerable question.
- #893 gate at 0.9: dev pipeline MRR 0.900 to 0.850 (gte) and 0.857 (gemma-q4); test 1.000 to 1.000 and 0.925. Behaviour cases and abstention unchanged.
- The two corpora disagree because they differ in kind: the golden questions were written to avoid the target's words, while BM25 alone scores 1.000 on the gate's dev questions. A change needs a larger set with ordinary wording; it belongs to #895.
- The higher floor for chunks sharing no query word (0.55) is **not** what holds the pipeline back: without it golden results moved by 0.001 at most, and the gate then answered every unanswerable question (0/5, 0/3) and failed two abstention cases. Keep it.

## Chunk prefix and boundaries (gte)

`shipped`: title, heading path, and a 120-character document summary on later chunks. `title-path`: no summary. `shuffled`: placebo, another document's summary. `none`: only the chunker's nearest heading. `sections`: cut at headings, title and path, no summary. MRR@10 / R@5:

| Variant | dense dev | dense test | pipeline dev | pipeline test | chunks | database MB |
|---|---|---|---|---|---|---|
| shipped | 0.400 / 0.608 | 0.353 / 0.520 | 0.342 / 0.489 | 0.362 / 0.453 | 1067 | 16.1 |
| title-path | 0.391 / 0.559 | 0.338 / 0.467 | 0.335 / 0.473 | 0.346 / 0.467 | 1067 | 16.1 |
| shuffled | 0.381 / 0.554 | 0.350 / 0.467 | 0.332 / 0.446 | 0.325 / 0.413 | 1067 | 16.2 |
| none | 0.369 / 0.559 | 0.332 / 0.427 | 0.332 / 0.473 | 0.329 / 0.453 | 1067 | 16.0 |
| sections | 0.385 / 0.565 | 0.353 / 0.480 | 0.336 / 0.468 | 0.339 / 0.493 | 1171 | 16.9 |

Against shipped: the placebo lost 0.054 dense R@5 on dev (p=0.053) and 0.053 on test (p=0.29), and 0.043 pipeline R@5 on dev (p=0.022); `title-path` lost 0.048 dense R@5 on dev (p=0.012); `none` lost 0.033 pipeline MRR on test (p=0.031). Most other differences have p>0.1. Indexing cost follows the chunk count; the summary adds about 80 characters per chunk on average.

169 of the 300 documents start with YAML frontmatter, and for them the "summary" is that frontmatter's text. On dev the summary beat the placebo with and without frontmatter (dense R@5 0.537 vs 0.485, and 0.788 vs 0.731).

## Reranker

Each reranker reordered the same candidates from the shipped first stage (searched with a limit of 50, so `none` differs slightly from the pipeline row above), then the first 10 chunks were scored. `capped` is what the product passes today: **the first 500 characters of a chunk, prefix included**. `full` is the whole chunk. Golden-set subset:

| Reranker, text, pool | dev MRR / R@5 / hit@3 | test MRR / R@5 / hit@3 | test MRR vs shipped | ms per query p50 / p95 (dev) |
|---|---|---|---|---|
| none | 0.324 / 0.462 / 0.398 | 0.343 / 0.440 / 0.387 | -0.056 (p=0.17) | 0 |
| ettin-fp32 capped 20 (shipped) | 0.460 / 0.575 / 0.532 | 0.399 / 0.533 / 0.427 | | 250 / 393 |
| ettin-fp32 capped 30 | 0.482 / 0.618 / 0.538 | 0.419 / 0.520 / 0.467 | +0.020 (p=0.38) | 374 / 585 |
| ettin-fp32 capped 50 | 0.494 / 0.645 / 0.554 | 0.435 / 0.520 / 0.467 | +0.036 (p=0.28) | 632 / 963 |
| ettin-fp32 full 20 | 0.492 / 0.591 / 0.548 | 0.424 / 0.560 / 0.480 | +0.024 (p=0.38) | 2171 / 2703 |
| ettin-int8 capped 20 | 0.453 / 0.554 / 0.484 | 0.408 / 0.507 / 0.453 | +0.009 (p=0.73) | 148 / 170 |
| ettin-int8 full 20 | 0.426 / 0.538 / 0.489 | 0.374 / 0.533 / 0.440 | -0.025 (p=0.43) | 1392 / 1836 |
| rerank-mini capped 20 | 0.422 / 0.522 / 0.484 | 0.401 / 0.520 / 0.480 | +0.002 (p=0.95) | 240 / 298 |
| rerank-mini full 20 | 0.425 / 0.527 / 0.489 | 0.473 / 0.533 / 0.493 | +0.074 (p=0.079) | 2187 / 2828 |
| horizon-q8 capped 20 | 0.470 / 0.559 / 0.511 | 0.424 / 0.533 / 0.507 | +0.025 (p=0.37) | 942 / 1097 |
| horizon-q8 capped 50 | 0.505 / 0.624 / 0.570 | 0.448 / 0.587 / 0.520 | +0.049 (p=0.22) | 2320 / 2714 |
| horizon-q8 full 20 | 0.490 / 0.608 / 0.559 | 0.509 / 0.600 / 0.560 | +0.109 (p=0.0025) | 5396 / 6531 |

- The product reranks `min(3 x limit, max(20, limit))` candidates: 20 at the 10 results measured here, 9 for the prompt hook (3 results). The hook waits 250 ms for the whole search; reranking 10 candidates took 124 ms p50 and 199 ms p95, and 20 took 250 ms p50.
- Pools of 30 and 50 helped on dev (+0.034 at 50, p=0.038) but not clearly on test, at 1.5 and 2.5 times the latency.
- Horizon on whole chunks passes p<0.01 on test but not the latency bar (over 5 s), and on dev it was not better (p=0.12).
- rerank-mini was worse than the shipped model on dev in every setting.
- The #893 gate cannot separate rerankers: its queries yield 1 to 7 candidates and every setting scored the same (0.900 dev, 1.000 test).

| Reranker | CPU ms per pair | wall ms per pair | load ms | RSS peak MB | 1-min load, start to end |
|---|---|---|---|---|---|
| ettin-fp32 | 166 | 41 | 480 | 712 | 4.5 to 5.7 |
| ettin-int8 | 105 | 26 | 309 | 528 | 5.7 to 5.5 |
| rerank-mini | 162 | 41 | 455 | 680 | 5.5 to 8.4 |
| horizon-q8 | 444 | 112 | 1760 | 1004 | 8.4 to 8.0 |

Per pair figures average capped and whole-chunk pairs (18225 per model).

**int8 score parity** against fp32 on the golden candidates: Pearson r 0.74 capped and 0.62 whole-chunk, largest score difference 0.69, same top candidate of 20 for 159 of 261 and 115 of 261 queries (gate: r 0.92, 30 of 30). It is not a drop-in replacement. At capped 20 its ranking quality could not be told apart from fp32 on either split; it saves 95 MB of download, about 180 MB of memory and 40% of the latency. Why it diverges, and whether another int8 export does better, was not examined.

## Limits

- Golden questions and labels were written by agents and not reviewed by a person; their deliberately different wording favours dense retrieval over keywords. The corpus is one repository's Markdown.
- 75 golden and 10 gate questions in test: effects under about 0.05 MRR cannot be seen, and dev and test disagree on several sizes.
- A shared machine with 24 hardware threads (AMD Ryzen AI 9 HX 470) under load; compare timings within a table, not with another host. CPU time includes ONNX Runtime threads spinning. The product does not limit threads as these runs did.
- Reranker latency is the sum of pairs scored one after another; the product submits them concurrently.
- Not tested: image or audio, non-English text, Matryoshka truncation of Gemma vectors, rerank-mini int8, whole-chunk reranking beyond 20 candidates.

## Follow-ups for a person

1. Dense weight: build a reviewed question set with ordinary wording, then re-tune under #895.
2. Reranker provisioning: decide whether `download-embeddings` should fetch it (+132 MB).
3. Reranker text: decide whether 500 characters is the intended input.
4. After 1, re-test EmbeddingGemma 2 q4 with a floor calibrated for abstention.
