# Comparing memory systems without comparing different things

This page compares gbrain, as this repository pins it ([the pin](gbrain-under-test.md#the-pin)), with published results for other memory systems.
Every row keeps its own measurement or access date; external sources were last checked September 9, 2026.
A source check confirms what an author published; it does not mean we reproduced the system.
Everything above [Changelog](#changelog) is current.

Before comparing two memory scores, ask what each system had to do. Find one useful conversation? Find every conversation needed? Return only the right facts? Write the right answer? Those are different jobs, and a system can do one well while struggling with another.

Gbrain has evidence for each stage. Its release configuration finds all labeled evidence on 451/470 answerable LongMemEval questions (95.96%, opaque session ids, gbrain `109b992`; [recount](benchmarks/2026-10-04-longmemeval-opaque-followups.md)). With opaque ids its house reader answers 439/500 (87.8%) with the reranker off and 453/500 with it on, and a `gpt-5.4` reader answers 447/500 on the reranker-off sessions ([re-run](benchmarks/2026-09-29-longmemeval-opaque-qa.md)). The [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) measures how much irrelevant memory search returns: the tight adaptive configuration with reranking has mean precision 0.5859 and recall 0.8250 on PrecisionMemBench, while broad hybrid returns many more distractions.

Those results give engineers useful choices. They do not establish one universal ranking of memory systems. Use [retrieval lessons](retrieval-lessons.md) for the practical conclusions and [settings](settings.md) for the controls behind them.

## Systems in the head-to-head scoreboard

The scoreboard and README describe each external system by kind. This table is the one place that maps a kind id
(`eval/systems/kinds.json`) to the product, the pinned version and the vendor's own benchmark code. Each product's
install bundle (Dockerfile, lockfile, compose file, shim and capability record) sits beside this page in
`docs/comparison-systems/<kind>/`, so a historical install can be rebuilt byte for byte. The harness and the shims
were first written for the open-source comparison plan (gbrain-evals#73, branch `capy/oss-memory-shootout` at
`1b7cc28`); its pilot notes stay on that branch.

| Kind id | Product | Pinned package | Vendor benchmark code |
|---|---|---|---|
| `ext-extract-first` | Mem0 (open-source) | mem0ai[nlp]==2.2.1 + fastembed + en_core_web_sm 3.8.0 | mem0ai/memory-benchmarks@4b61c5d |
| `ext-memory-bank` | Hindsight | hindsight server 0.10.2 (vectorize-io/hindsight@5fc4ce20917b916240cef27c212c387a177f115b, tag v0.10.2) + hindsight-client==0.10.2 | vectorize-io/agent-memory-benchmark@f618ed7 |
| `ext-graph-pipeline` | Cognee | cognee==1.6.2 | topoteretes/cognee@ba3631f, cognee/eval_framework/beam/ |
| `ext-temporal-graph` | Graphiti (open-source; the hosted Zep service is built on it) | graphiti-core==0.30.2 (getzep/graphiti@eaa4128681bc53487138a4bbc22d58336ebe70d2, tag v0.30.2) | getzep/zep-papers@4b7f26c, LoCoMo scripts |
| `ext-markdown-kb` | `ext-markdown-kb` (copyleft, run unmodified, no vendor code copied) | `ext-markdown-kb` 0.23.2 (tag `v0.23.2`, commit `c0bd87c6d5a4a58034b1d6c8c5018e443b0bd048`) | pinned `ext-markdown-kb` benchmark reference at `c0bd87c`, `benchmarks/` (no vendor code copied) |
| `ext-agent-runtime` | Letta Code | @letta-ai/letta-code@0.34.4 | none for memory QA |
| `ext-verbatim-session` | MemPalace (raw vector mode and the LoCoMo hybrid mode with the LLM reranker off) | mempalace==3.10.0 (MemPalace/mempalace@22fd87f) | MemPalace/mempalace@22fd87f benchmarks/locomo_bench.py |

The machine-readable pin table below is what `bun run eval:scoreboard check` validates against the bundles (lockfile
and capability-record hashes).

Since 2026-11-23 six bundles lock patched releases of Python packages with published security advisories (aiohttp,
anyio, certifi, cryptography, httpcore2, httpx2, pyjwt, urllib3 and yarl), so their lock hashes, and the capability
hashes of the three bundles whose capability record names the lock, differ from the ones earlier campaigns recorded.
Every campaign that built these bundles before that date, the Q1 scoreboard, F6, RS1, BG1 and BG1-C among them, ran on
the earlier locks, and its published rows keep the hashes it recorded. Runs started after that date build from the
hashes below. The [changelog](#2026-11-23-security-fixes-in-six-bundle-locks) lists both.

```json
[
  {
    "kind": "ext-extract-first",
    "product": "Mem0 (open-source)",
    "package": "mem0ai[nlp]==2.2.1 + fastembed + en_core_web_sm 3.8.0",
    "image": null,
    "lock_file": "docs/comparison-systems/ext-extract-first/uv.lock",
    "lock_sha256": "9c32b495ffd262519959b9d00c5d7b7a3db453765c5a6c9324008bc3e5fbaeae",
    "capability_sha256": "0acaff3ad67dc0f43af54a45d13f1ca331acf695c6054c02be8d2659b3aa992f",
    "vendor_benchmark_code": "mem0ai/memory-benchmarks@4b61c5d"
  },
  {
    "kind": "ext-memory-bank",
    "product": "Hindsight",
    "package": "hindsight server 0.10.2 (vectorize-io/hindsight@5fc4ce20917b916240cef27c212c387a177f115b, tag v0.10.2) + hindsight-client==0.10.2",
    "image": "ghcr.io/vectorize-io/hindsight:0.10.2@sha256:d1840062a5b79940ab7a9f4809ceb90fc776d4ad737cd9329e9b5836cc64ab70",
    "lock_file": "docs/comparison-systems/ext-memory-bank/uv.lock",
    "lock_sha256": "29b875e0c591f5314b095923a248b5c8c02e85686d8699c517270ad508327ddf",
    "capability_sha256": "555bd44417bb773fd1671d76c857570e0811687147748fd1a8f8d2aa9a044d39",
    "vendor_benchmark_code": "vectorize-io/agent-memory-benchmark@f618ed7"
  },
  {
    "kind": "ext-graph-pipeline",
    "product": "Cognee",
    "package": "cognee==1.6.2",
    "image": "built from docs/comparison-systems/ext-graph-pipeline/Dockerfile on python:3.12-slim@sha256:02108f5d322dd89f1c9e552442c25acb0543dfdbc455693a5599624f20d9155d with uv 0.12.3; the run receipt records the built image id",
    "lock_file": "docs/comparison-systems/ext-graph-pipeline/uv.lock",
    "lock_sha256": "bdfac8b636e4b5ea9d811fb49824a59669d4580865409abc07228759780bcaa6",
    "capability_sha256": "86e4ca8e2607db49f7befc21c5c95cf2a7b8a17b55ba7978b9b40ffffef10119",
    "vendor_benchmark_code": "topoteretes/cognee@ba3631f, cognee/eval_framework/beam/"
  },
  {
    "kind": "ext-temporal-graph",
    "product": "Graphiti (open-source; the hosted Zep service is built on it)",
    "package": "graphiti-core==0.30.2 (getzep/graphiti@eaa4128681bc53487138a4bbc22d58336ebe70d2, tag v0.30.2)",
    "image": "shim built from graphiti/Dockerfile on python:3.12-slim@sha256:02108f5d322dd89f1c9e552442c25acb0543dfdbc455693a5599624f20d9155d",
    "lock_file": "docs/comparison-systems/ext-temporal-graph/uv.lock",
    "lock_sha256": "6894bade472d3c319bc23ca49fa3f21bcec7fa28a8e9f5c991adc1aa0329f3ea",
    "capability_sha256": "f1c8d049178523ac09546a52fb492dee0651cdb3da4de27987754428baa01dc3",
    "vendor_benchmark_code": "getzep/zep-papers@4b7f26c, LoCoMo scripts"
  },
  {
    "kind": "ext-markdown-kb",
    "product": "ext-markdown-kb (copyleft, run unmodified, no vendor code copied)",
    "package": "ext-markdown-kb 0.23.2 (tag v0.23.2, commit c0bd87c6d5a4a58034b1d6c8c5018e443b0bd048)",
    "image": null,
    "lock_file": "docs/comparison-systems/ext-markdown-kb/uv.lock",
    "lock_sha256": "90b883f1f3dbd094efb7c46fe647f8558ee2a94097ba513eba4ccfdcf97004ae",
    "capability_sha256": "ee6f886b0c7bd600cecc2f24ec519aada1f12c6ffd155ce4c163b23a19f821fd",
    "vendor_benchmark_code": "ext-markdown-kb@c0bd87c, benchmarks/ (copyleft, run unmodified, no vendor code copied)"
  },
  {
    "kind": "ext-agent-runtime",
    "product": "Letta Code",
    "package": "@letta-ai/letta-code@0.34.4",
    "image": "letta/letta:0.34.4@sha256:8ee7fb697e7f08b121a487b48315d45c64b195c12418264b091371c9e8ab3a5c (Letta Code 0.34.4, OCI label revision f898fda60932b34ddbcfd389ea414515b0a5d272 = letta-ai/letta-code tag v0.34.4; the retired Python server is not in this image)",
    "lock_file": null,
    "lock_sha256": null,
    "capability_sha256": "d55c28c953bedbf9bc4b47a7f97943a9850ce5333b46260ffa429447c86ca72e",
    "vendor_benchmark_code": "none for memory QA"
  },
  {
    "kind": "ext-verbatim-session",
    "product": "MemPalace (raw vector mode and the LoCoMo hybrid mode with the LLM reranker off)",
    "package": "mempalace==3.10.0 (MemPalace/mempalace@22fd87f09c19d5ffb2d6966486483353937931c0)",
    "image": "built from the bundle Dockerfile on python:3.12-slim-bookworm; the run receipt records the image id",
    "lock_file": "docs/comparison-systems/ext-verbatim-session/uv.lock",
    "lock_sha256": "b377f8765698db332fc07b0510511615ca4962f21e97746e96f3d850172fd06f",
    "capability_sha256": "ffd48dae0fcd93b2bc72a1bddd5ae773411052c4b200010b6ca6da0f9d288203",
    "vendor_benchmark_code": "MemPalace/mempalace@22fd87f benchmarks/locomo_bench.py"
  }
]
```

### Builds the Q1 scoreboard measured

The scoreboard report's Build column labels each row with the build it measured, and never with a product name. An
external row reads `bundle lock <hash>, capabilities <hash>`: the first eight characters of the `lock_sha256` and
`capability_sha256` values in the pin table at the tree each Q1 campaign launched from (`eval/runner/q1/publish.ts`),
which name the kind's product and package. The table is the same at every Q1 launch tree, and it is the table above as
it stood before the 2026-11-23 security fixes. gbrain rows name the commit and version the campaign pinned.

| Kind id | Build label in the Q1 report |
|---|---|
| `gbrain-defaults` | gbrain f05943e6 (0.60.138.0), every sealed and public row (A14, A15) |
| `gbrain-defaults`, found-and-fixed appendix only | gbrain 7aa2caa0 (0.60.106.0), the public-v2 rows (A15) |
| `ext-extract-first` | bundle lock 9777b7a8, capabilities 0acaff3a |
| `ext-memory-bank` | bundle lock f54d89df, capabilities 23a033f4 |
| `ext-graph-pipeline` | bundle lock 59af44d5, capabilities e00e4600 |
| `ext-temporal-graph` | bundle lock 4ce9b216, capabilities 0ae56345 |
| `ext-markdown-kb` | bundle lock e1a14a19, capabilities 4e95f8ef |
| `ext-agent-runtime` | bundle capabilities d55c28c9 (the table pins no lockfile for it) |
| `ext-verbatim-session` | bundle lock e2e066bf, capabilities ffd48dae |
| `baseline-*` | harness baseline (no external system) |

## Four questions hidden inside the word “recall”

| Measure | What a passing result means | A failure it can hide |
|---|---|---|
| Any-hit retrieval | At least one required source was returned | A second required source is missing |
| Strict all-hit retrieval | Every labeled source was returned | The writer misreads the sources |
| Returned-set precision | A large share of returned facts are relevant | Useful facts were left out |
| Answer accuracy | A judge accepts the generated answer | Which stage helped or failed is unclear |

Suppose one session records a running workout and another records yoga. A question asking for total exercise time needs both. Any-hit can give full credit after finding only running. Strict retrieval catches the omission. Even with both sessions present, a writer can add the times incorrectly.

A fifth detail matters: what does K count? Gbrain's ordinary LongMemEval path returns five chunk rows, then scores the distinct sessions represented by those rows. Another system may return five complete sessions. A third may retrieve twenty candidates, rerank them, and give an answering model thousands of words. The same `@5` label does not make their full protocols identical.

## LongMemEval: the evidence we have

The official [retrieval evaluator](https://github.com/xiaowu0162/LongMemEval/blob/main/src/retrieval/eval_utils.py) distinguishes `recall_all` from `recall_any`. Its [printing code](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/print_retrieval_metrics.py) excludes abstention questions for retrieval. For the cleaned small split, that leaves 470 of 500 questions. Answer accuracy includes the 30 abstention questions.

The September 6 run measured gbrain v0.48.4.0 at `2efaaf8f8a817b5b82e023383618fdcdb1cc5f7d` (receipts from the pre-squash branch head `fd7e7fd9`).
This repository now installs a later commit ([the pin](gbrain-under-test.md#the-pin)), so a fresh `bun install` does not reproduce that code exactly.
The run used cached OpenAI `text-embedding-3-large` embeddings at 1,536 dimensions, balanced search, Voyage `rerank-2.5`, autocut off, relational pin three, and lexical metadata gating.
The embedding choice pins this experiment; the current new-install embedding default is a different setting.

Without reranking, gbrain found all evidence on 439/470 questions (93.40%) and some evidence on 464/470 (98.72%). With reranking, the counts were 449/470 (95.53%) and 469/470 (99.79%). The paired strict comparison gained 18 questions and lost eight. The result supports the reranker in this configuration, while making its losses visible. October 4, 2026: [recounted with opaque session ids](benchmarks/2026-10-04-longmemeval-opaque-followups.md) at gbrain `109b992`, the counts are 434/470 and 463/470 without the reranker and 451/470 and 470/470 with it (+23/−6 paired); the published numbers are confirmed.

The detailed source table below preserves earlier external snapshots. Rows saying “our recomputation” are counts from published rankings, not new executions of the external software. QA rows are deliberately labeled: their percentages cannot be ranked against retrieval percentages.

| System | Headline | Metric | k | n | LLM in loop | Source |
|---|---|---|---|---|---|---|
| MemPal hybrid v4 + LLM rerank (published) | 100% (500/500) claimed 2026-03-25; 99.2% (496/500) in the committed 2026-04-14 reproduction; README says "at least 99%" | R@5 (**any-hit**); LLM reranks the top-20 candidates | 5 | 500 incl. 30 abstention | yes (Claude Haiku/Sonnet for the 100% runs; minimax-m2.7 via Ollama in the committed reproduction) | [BENCHMARKS.md](https://github.com/MemPalace/mempalace/blob/main/benchmarks/BENCHMARKS.md); the last 99.4% to 100% step was three hand-coded fixes for three failing Qs (their own caveat) |
| MemPal hybrid v4 + LLM rerank (our recomputation) | **90.0%** (423/470; 449/500 = 89.8% with abstentions) | `recall_all@5` (strict), our recomputation from their committed per-question rankings joined to official gold labels; rechecked 2026-09-09 | 5 | 470 | yes (LLM reranker over top-20) | [results_mempal_hybrid_v4_llmrerank_session_20260414_1659.jsonl](https://github.com/MemPalace/mempalace/blob/main/benchmarks/results_mempal_hybrid_v4_llmrerank_session_20260414_1659.jsonl), accessed 2026-09-02 |
| MemPal hybrid v4, held-out (published) | 98.4% R@5 (443/450); 99.8% R@10 (449/450) | R@5 (**any-hit**); keyword/temporal/name boosts, no LLM | 5 | 450 held-out (seed 42, tuned on the other 50; incl. 26 abstention) | none | [BENCHMARKS.md](https://github.com/MemPalace/mempalace/blob/main/benchmarks/BENCHMARKS.md), their held-out figure; distinct from the full-set reranked run |
| MemPal hybrid v4, held-out (our recomputation) | **88.7%** (376/424; 399/450 with abstentions) | `recall_all@5` (strict), our recomputation from their committed rankings; subset of a tuned split, loosely comparable | 5 | 424 | none | [results_mempal_hybrid_v4_held_out_session_20260414_1634.jsonl](https://github.com/MemPalace/mempalace/blob/main/benchmarks/results_mempal_hybrid_v4_held_out_session_20260414_1634.jsonl), accessed 2026-09-02 |
| MemPal raw (ChromaDB), published | 96.6% (483/500; 454/470 on non-abstention) | R@5 (**any-hit**, per [arXiv 2604.21284](https://arxiv.org/abs/2604.21284); 29 of 30 abstention Qs score as hits) | 5 | 500 | none | their public-facing headline; [issue #29](https://github.com/MemPalace/mempalace/issues/29) |
| MemPal raw (ChromaDB), our recomputation | **85.7%** (403/470; 425/500 = 85.0% with abstentions) | `recall_all@5` (strict), our recomputation from their committed rankings; their logged any-hit reproduced with 0 mismatches. Per type strict vs any-hit: multi-session 77.7% vs 99.2%, temporal 76.4% vs 94.5%, knowledge-update 97.2% vs 100% | 5 | 470 | none | [results_mempal_raw_session_20260414_1629.jsonl](https://github.com/MemPalace/mempalace/blob/main/benchmarks/results_mempal_raw_session_20260414_1629.jsonl), accessed 2026-09-02 |
| ContextFit token-native + evidence certificates | 84.3% All@5 (396/470, 2026-05-24) / 96.8% Any@5; 80.43% All@5 (378/470, 2026-05-16) | All@ + Any@ (their harness, "cleaned" dataset; custom harness; see optional type-routing caveat below) | 5 | 470 | none (no vector DB) | [whitepaper](https://www.context.fit/whitepaper.html), accessed 2026-09-01 |
| ContextFit + OpenAI embedding fusion | 87.45% All@5 (411/470, 2026-05-24) / 98.3% Any@5 (98.94% = 465/470 route-gated) / 99.2% Any@10 | All@ + Any@ (their harness, "cleaned" dataset; custom harness; see optional type-routing caveat below) | 5 / 10 | 470 | none (embeddings as fusion signal, no LLM call) | [whitepaper](https://www.context.fit/whitepaper.html), accessed 2026-09-01; May 2026 artifact in [issue #10](https://github.com/garrytan/gbrain-evals/issues/10) |
| Lethe v1 | 93.8% overall | R@5, "gold session in top-k" (any-hit-shaped; `recall_all` unstated) | 5 | 500 (no abstention exclusion) | none | [arXiv 2606.15903](https://arxiv.org/abs/2606.15903), Appendix Q Table 16 |
| LongMemEval paper (Wu et al.), Stella V5 session-level, `_m` split | 0.706 R@5 / 0.783 R@10 (K=V); 0.732 R@5 / 0.862 R@10 (K=V+fact); Appendix E.2 sweep R@5: BM25 0.634, Contriever 0.723, Stella 0.720 | `recall_all@k` (strict, per the evaluator code) | 5 / 10 | 470 | none | [arXiv 2410.10813v2](https://arxiv.org/html/2410.10813v2) Table 3 + Appendix E.2; Table 3 is `_m` (500-session haystacks); the Appendix E.2 sweep does not state its split (M inferred); not a matched S-split comparison |
| agentmemory (rohitg00) | 95.2% R@5 (BM25 + vector); 98.6% R@10; 99.4% R@20; BM25-only R@5 86.2% | R@k (**any-hit**; abstention filter never fires, so all 500 count) | 5 / 10 / 20 | 500 | none | [LONGMEMEVAL.md](https://github.com/rohitg00/agentmemory/blob/main/benchmark/LONGMEMEVAL.md), accessed 2026-09-02 |
| Mastra Observational Memory | 94.87% macro (unweighted mean of six category accuracies) / 93.6% micro (468/500), gpt-5-mini actor; 93.27% (gemini-3-pro-preview); 84.23% macro / 84.8% micro (gpt-4o) | QA-acc (NOT R@k), gpt-4o judge, official prompts; full-context compression system, no recall@k exists | n/a | 500 (abstentions folded into their categories) | yes (gpt-5-mini) | [mastra.ai/research/observational-memory](https://mastra.ai/research/observational-memory), accessed 2026-09-02 |
| Supermemory (research page) | 95% overall (own page); 81.6% (gpt-4o reader) / 85.2% (gemini-3-pro reader) as listed by Mastra | QA-acc (NOT R@k); the page labels it "Recall@k=15 with aggregation" but the same figures sit in its gpt-4o LLM-as-judge table, so it is answer accuracy with top-15 retrieval, mislabeled as recall | n/a (top-15 retrieval) | 500 | yes | [supermemory.ai/research/longmembench](https://supermemory.ai/research/longmembench/), accessed 2026-09-02; [mastra research page](https://mastra.ai/research/observational-memory) |
| Supermemory "99% SOTA" post | ~99%; 98.60% is pass@8 (correct if any of 8 variants got it); 97.20% majority vote | QA-acc (NOT R@k) | n/a | 500 | yes (Gemini-2/GPT-4o ensemble) | [their ASMR post](https://supermemory.ai/blog/we-broke-the-frontier-in-agent-memory-introducing-99-sota-memory-system/); self-declared parody, authors flag it as experimental, not production |
| Memoria (MatrixOrigin) | 88.78% (443/499, claude-opus-4.6 reader) / 84.97% (424/499, gpt-5.4 reader) / 70.74% (353/499, claude-sonnet-4.5 reader), three readers on identical frozen retrieval | QA-acc (NOT R@k), gpt-5.4 judge; title says "retrieval" but no recall metric is reported | n/a (10 memories/Q) | 499 judged of 500 (1 timeout; abstention included) | yes | [their post](https://medium.com/@matrixorigin-database/benchmarking-memoria-on-longmemeval-strong-memory-retrieval-clear-reader-separation-ee6c89c75d76) ([mirror](https://dev.to/origin_matrix_b790e656217/benchmarking-memoria-on-longmemeval-strong-memory-retrieval-clear-reader-separation-435b)) |
| Mem0 (self-reported, April 2026 algorithm) | 94.4% (472/500) at top-200; 94.8% (474/500) at top-50; earlier 93.4% (2026-04). Per type at 94.4: single-session-user 98.6, single-session-assistant 98.2, single-session-preference 96.7, knowledge-update 93.6, temporal 97.0, multi-session 88.0 | QA-acc (NOT R@k), gpt-4o answerer from up to 200 retrieved memories + gpt-4o judge; the "at Top-k" cutoffs are QA accuracy per cutoff, not recall@k; no LongMemEval retrieval metric published | n/a | 500 incl. abstention (`longmemeval_s_cleaned` pinned in run.py) | yes | [mem0ai/memory-benchmarks](https://github.com/mem0ai/memory-benchmarks), accessed 2026-09-02; [mem0.ai blog, 2026-05-11](https://mem0.ai/blog/ai-memory-benchmarks-in-2026) (per-type figures; the 94.4% overall sits in the page meta, the repo carries the count) |
| Mem0 (independent, arXiv 2603.04814) | 49.00%; long-context GPT-5-mini 82.40% in the same paper | QA-acc (NOT R@k), GPT-5-mini judge, 3-vote majority, GPT-5-nano extraction | n/a | 500 | yes | [arXiv 2603.04814](https://arxiv.org/html/2603.04814) |
| MemCog (WeChat/Tencent) | 95.80 overall; multi-session 92.48; knowledge-update 91.03; temporal 98.50; single-user 100.00; ablations 95.00 (no proactive) / 93.37 (no graph overlay) | QA-acc (NOT R@k), GPT-4o judge; split and answer backbone not stated, baselines copied from other papers; no LongMemEval retrieval metric at all | n/a | 500 (S split inferred) | yes | [arXiv 2605.28046v1](https://arxiv.org/html/2605.28046v1) |
| Zep (research page, 2026) | 90.2% (451/500); multi-session 83.5%; retrieval latency 104/162 ms p50/p95 | QA-acc (NOT R@k), gpt-5.4 reader (medium reasoning) + gpt-5.4 judge, cross-encoder reranking; the 2025 paper's gpt-4o reader scored 71.2% (gpt-4o-mini 63.8%) | n/a | 500 incl. abstention | yes | [getzep.com/research](https://www.getzep.com/research/), accessed 2026-09-02; [arXiv 2501.13956](https://arxiv.org/abs/2501.13956) |
| Redis Agent Memory, Remis + Instruct (published, 2026-06) | 86.14% task-averaged (unweighted mean of six category accuracies). Per type: single-session-user 97.14, single-session-preference 73.33, single-session-assistant 100.0, multi-session 75.94, temporal 81.95, knowledge-update 88.46; "Instruct" alone 71.24% | QA-acc (NOT R@k), gpt-4o answerer with the harness's one-shot prompt + gpt-4o judge with LongMemEval's official prompts; Remis top_k=5, context_window=1; Instruct search_limit=40 | n/a | 500 (cleaned Small; abstentions folded into their types) | yes (gpt-4o) | [redis/redis-ai-research-public](https://github.com/redis/redis-ai-research-public/blob/7dbb607e1d6a439b14b7d35a45624e82a54e0a8f/docs/longmemeval-agent-memory/data/results.json) `7dbb607e`, accessed 2026-11-19; harness [redis/agent-memory-server](https://github.com/redis/agent-memory-server/tree/843d2078830f7297882316efb1aae0fb7ae1481f/agent-memory-benchmark) `843d2078`, open source (Apache-2.0) and vendored in [eval/redis-agent-memory-benchmark](../eval/redis-agent-memory-benchmark/README.md); aggregates only, no per-question outputs |
| **gbrain v0.60.752.0 (2026-11-21), on Redis's open harness** | **79.2% task-averaged** (95% interval 75.5% to 83.0%) with Redis's gpt-4o reader and judge; per type: single-session-user 92.9, single-session-preference 43.3, single-session-assistant 100.0, multi-session 78.2, temporal 75.2, knowledge-update 85.9. claude-opus-5-5 reader on the same conversations: 94.8% task-averaged, 469/500 overall | QA-acc (NOT R@k), the vendored harness's dataset loader, one-shot answer prompt, LongMemEval's official judge prompts and Redis's yes/no parse; the first 5 distinct conversations behind `query {limit: 10, autocut: false}`, whole | n/a (5 conversations) | 500 | yes (gpt-4o) | [results](benchmarks/2026-11-20-longmemeval-redis-harness.md); development evidence, paired outputs for gbrain only |
| Hindsight (Vectorize) | 91.4% (Gemini-3 answerer, own repo; per category 97.1 / 96.4 / 80.0 / 94.9 / 91.0 / 87.2); 89.0% (GPT-OSS-120B); 94.6% on the vendor page (backbone undisclosed) | QA-acc (NOT R@k), LLM judge (GPT-OSS-120B judge in the paper); vendor page markets it under non-official category names | n/a | 500 incl. abstention | yes | [vectorize-io/hindsight-benchmarks](https://github.com/vectorize-io/hindsight-benchmarks); [hindsight.vectorize.io](https://hindsight.vectorize.io/blog/2026/03/23/agent-memory-benchmark), accessed 2026-09-02 |
| ByteRover, earlier runs | 92.8% (464/500) run 1; 92.2% (461/500) run 2 | QA-acc (NOT R@k), Gemini 3.1 Pro answerer, Gemini 3 Flash or 3.1 Pro judge; competitor rows on their page are copied from vendors with different judges | n/a | 500 incl. abstention | yes | [byterover.dev blog](https://www.byterover.dev/blog/benchmark_ai_agent_memory_real_production_byterover_top_market_accuracy_longmemeval), accessed 2026-09-02 |
| **gbrain v0.59.13.0 (2026-09-29), opaque session ids** | **87.8% (439/500)** house reader; 86.0% (430/500) GPT-4o reader on the same retrieved sessions (paired +21/−30, exact McNemar p = 0.26); official `evaluate_qa.py` judge 443/500 and 432/500 | QA-acc (NOT R@k). House: claude-sonnet-4-6, notes mode, 1,024 output tokens, full sessions behind the top-5 chunks. GPT-4o arm: `gpt-4o-2024-08-06` with LongMemEval's official `run_generation.py` reading prompt (JSON history, step by step), temperature 0. Reranker off, autocut off; gpt-4o judges; retrieval on the same rows 435/470 recall_all@5 | n/a | 500 incl. abstention | yes, `docs/benchmarks/2026-09-29-longmemeval-opaque-qa.md` | Leak-free replacement for the September 6 row, whose 86.6% (433/500) is invalid ([corrections](corrections.md)), in a different configuration (reranker off, notes reader), so it does not measure the leak. Retrieval, context size and judges still differ from vendor rows; no comparison claimed |
| **gbrain v0.60.37.0 retrieval (2026-10-04), frontier reader** | **89.4% (447/500)** `gpt-5.4` reader (medium reasoning) with LongMemEval's official reading prompt; official `evaluate_qa.py` judge 448/500. GPT-4o on the identical prompts: 430/500 (paired +33/−16, exact McNemar p = 0.021) | QA-acc (NOT R@k). The prompts are the 2026-09-29 GPT-4o arm's, byte for byte: the distinct sessions behind gbrain's top-5 chunks, reranker off (435/470 recall_all@5), JSON history, step by step; gpt-4o judges | n/a | 500 incl. abstention | yes, `docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md` | Same reader model as Zep's 90.2% and Memoria's 84.97%, but retrieval and judge differ (Zep used a gpt-5.4 judge); no ranking claimed |
| ContextFit fusion QA | 84.8% overall / 86.81% task-averaged (May note); 81.8% through the official `evaluate_qa.py` with a fresh GPT-4o judge (task-averaged 83.5%); 87.2% with a GPT-5-mini answerer + local GPT-4o judge (85.2% with a GPT-4o answerer) | QA-acc (NOT R@k), their pipeline | n/a | 500 incl. 30 abstention | yes (GPT-4o or GPT-5-mini generation + GPT-4o judge) | [their QA note](https://www.context.fit/longmemeval-fusion-qa-20260519.html), reported in [issue #10](https://github.com/garrytan/gbrain-evals/issues/10); [cf repo QA evidence](https://github.com/ContextFit/cf/blob/master/benchmarks/longmemeval_contextfit_qa_evidence_20260516.md) |

## What the closest retrieval comparisons tell us

On September 9 we downloaded MemPalace's three cited per-question files and joined their first five ranked session IDs to official cleaned gold. We reproduced every saved any-hit flag with zero mismatches. Strict counts were 403/470 for raw retrieval, 376/424 for the held-out hybrid subset, and 423/470 for the full reranked run. These confirm the strict recomputations first published here September 2.

The held-out file has 443/450 any-hits, which rounds to 98.4%. Excluding abstentions, its any-hit count is 417/424. Raw retrieval has 454/470 any-hits and the reranked file has 467/470. These counts let readers compare the same metric while keeping the different subsets visible.

Gbrain's strict scores are higher than those particular saved MemPal rankings. That is a useful result for the tested pipelines. It does not isolate why. Embedding models, chunking, candidate selection, and ranking all differ, and no matched embedder experiment exists, so this page makes no claim that embedding quality explains the gap.

[MemPalace's own benchmark notes](https://github.com/MemPalace/mempalace/blob/main/benchmarks/BENCHMARKS.md) disclose that the final move to its historical 100% any-hit result was developed against three known failing questions. Its later committed rerank reproduction is 496/500 any-hit, or 99.2%. The tuned headline, held-out subset, and full reproduction are separate observations. An [independent architecture analysis](https://arxiv.org/abs/2604.21284) also discusses the any-hit distinction; the counts here come directly from the primary ranking files.

ContextFit publishes both All@ and Any@. Its [whitepaper](https://www.context.fit/whitepaper.html), checked September 9, still reports 84.3% All@5 for its token-native path and 87.45% for optional embedding fusion, with route-gated Any@5 of 98.94%. Its earlier [May artifact](https://github.com/garrytan/gbrain-evals/issues/10) reported All@5 83.62%, All@10 91.28%, Any@5 96.60%, Any@10 98.72%, and MRR 0.8999. Those describe different recorded configurations.

We found no gold-ID prefix check in ContextFit's primary repository. A narrower, verifiable qualification applies: at commit `be36da8da17fdec0ee23bc6ecb1e2d7912eea325`, optional coverage and temporal paths in [the benchmark runner](https://github.com/ContextFit/cf/blob/be36da8da17fdec0ee23bc6ecb1e2d7912eea325/benchmarks/longmemeval_contextfit.py#L691) route using the dataset's `question_type`. The [May 16 token-only command](https://github.com/ContextFit/cf/blob/master/benchmarks/longmemeval_token_only_leaderboard_evidence_20260516.md) enables coverage reranking. That warrants a matched query-only check; it does not establish that every later whitepaper row used the same path or that the ranker read answer IDs.

Lethe's [paper](https://arxiv.org/html/2606.15903) reports 93.8% session R@5 over 500 questions. The strict variant is not established by that label, so it belongs beside a qualified any-hit comparison. [Agentmemory](https://github.com/rohitg00/agentmemory/blob/main/benchmark/LONGMEMEVAL.md) publishes 95.2% R@5 for BM25 plus vectors and 86.2% for BM25 alone. Those are useful local-stack references, not evidence that hosted embeddings explain every difference from gbrain.

The original LongMemEval paper's [Table 3](https://arxiv.org/html/2410.10813v2) uses the harder `_m` history. Its session-retrieval numbers are not competing `_s` scores. Gbrain needs a run on that split before claiming a comparison.

## Answer quality depends on the reader too

With opaque session ids, gbrain's house reader answers 439/500 (87.8%) with the reranker off, and a GPT-4o reader with the official reading prompt scores 430/500 on the same retrieved sessions, not a demonstrated difference ([re-run](benchmarks/2026-09-29-longmemeval-opaque-qa.md)). The historical 86.6% (433/500) is invalid: the answer model saw each session's raw id, and LongMemEval's evidence sessions, and only those, have ids starting with `answer_`. The same re-run found that the reader's evidence budget matters most: with only the five retrieved chunks instead of full sessions, the same reader fell from 89/100 to 65/100 on a fixed subset, while three different prompts over those chunks tied. The paragraph below describes the historical September 6 run. Retrieval scores are not affected as far as a 30-question check can tell; see the [notice in the full report](benchmarks/2026-09-06-longmemeval-ranker-wave.md). The result used a Sonnet 4.6 reader, a 512-token answer limit, full sessions represented by the first five chunks with a 60,000-character cap per session, and a GPT-4o judge. An abstention instruction and data-boundary wrappers differ from the original prompts. The [full report](benchmarks/2026-09-06-longmemeval-ranker-wave.md) discloses those choices and the limits of its compacted receipts.

Several external QA results are higher. They remain useful targets, but changing the reader, judge, context budget, or aggregation can move the score independently of retrieval. [Memoria's own experiment](https://dev.to/origin_matrix_b790e656217/benchmarking-memoria-on-longmemeval-strong-memory-retrieval-clear-reader-separation-435b) makes this particularly clear: identical retrieved memories produced 88.78%, 84.97%, and 70.74% answer accuracy with three readers, judged by GPT-5.4. One timeout left 499 scored questions.

[Mastra's report](https://mastra.ai/research/observational-memory) publishes six category counts. They total 468/500 = 93.6%; averaging the six category percentages equally gives its 94.87% headline. Both aggregations can be useful, but only one treats every question equally. The same distinction gives 84.8% per-question accuracy for its GPT-4o run, beside the reported 84.23% category average.

[Mem0's benchmark repository](https://github.com/mem0ai/memory-benchmarks) reports 472/500 and 474/500 with different retrieval cutoffs. The [independent 49.00% experiment](https://arxiv.org/html/2603.04814) uses a different extraction and judging setup. [Zep's 90.2% page](https://www.getzep.com/research/) and its [older 71.2% paper result](https://arxiv.org/abs/2501.13956) likewise use different model protocols. These are not paired measurements proving one product rose or fell by the difference.

[Hindsight's repository](https://github.com/vectorize-io/hindsight-benchmarks) reports 91.4% with Gemini-3 and 89.0% with GPT-OSS-120B; its [vendor post](https://hindsight.vectorize.io/blog/2026/03/23/agent-memory-benchmark) lists 94.6% under a less specific protocol. [MemCog's paper](https://arxiv.org/html/2605.28046v1) reports 95.80% QA accuracy. We retain each attribution rather than selecting whichever headline makes gbrain look best.

The [ByteRover page](https://www.byterover.dev/blog/benchmark_ai_agent_memory_real_production_byterover_top_market_accuracy_longmemeval), checked September 9, adds a 96.1% result for v2.1.5 and preserves earlier 92.8% and 92.2% runs, which the table labels as earlier runs. All remain external QA results with their own protocol.

The two old Supermemory URLs currently redirect to its homepage and blog index. Their 95%, experimental 98.60% pass@8, and 97.20% majority-vote figures remain a historical September 2 source record, not newly verified claims. Pass@8 means at least one of eight tries passed; it is not single-answer accuracy. The OMEGA 95.4% and older Mem0 93.4% figures in the September 6 report are also historical external citations with unmatched protocols, not comparison targets established by this harness.

## What gbrain's other configurations teach us

The [May report and September 2 rerun](benchmarks/2026-05-07-longmemeval-s.md) retain the earlier 438/470 unreranked and 448/470 reranked results. Both explicitly disabled autocut, even though the prose originally called the reranked row a complete release default. Fetching extra chunks to fill five distinct session slots raised each by one question, to 439 and 449.

The September 6 experiment then isolated autocut. With reranking on, the old cut scored 379/470; disabling it scored 449/470. Released tokenmax with expansion, reranking, and no cut scored 436/470. Expansion without reranking scored 255/470, and limiting expansion's fusion budget to 0.25 recovered it to 394/470, still below plain hybrid. These are stronger grounds for choosing balanced mode at a small result budget than any broad claim that adding more retrieval machinery must help. October 4, 2026: recounted with opaque ids at gbrain `109b992`, autocut on scored 384/470 against 451/470 off, but expansion without reranking scored 436/470 (budget 0.25: 435/470), level with plain hybrid at 434/470. The expansion losses do not reproduce at current gbrain with opaque ids ([report](benchmarks/2026-10-04-longmemeval-opaque-followups.md)).

Graph relationships and curated-source priorities need other fixtures. LongMemEval has no useful graph edges for the relational pin to exercise. The [fresh report](benchmarks/2026-09-09-retrieval-refresh.md) and [retrieval lessons](retrieval-lessons.md) explain those cases. The old difference between graph-first and text adapters is not a graph-only causal measurement.

## ConvoMem: an unrun comparison for gbrain

This historical table comes from [MemPalace's benchmark page](https://github.com/MemPalace/mempalace/blob/main/benchmarks/BENCHMARKS.md), checked again September 9. ConvoMem contains over 75,000 QA pairs, but the page's reproduction command uses a limit of 50 per category; the dataset size must not be treated as the number evaluated in this row.

| System | Score | Notes |
|---|---|---|
| MemPal | 92.9% | verbatim text + semantic search |
| Gemini (long context) | 70-82% | full history in context window |
| Block extraction | 57-71% | LLM-processed blocks |

There is no gbrain ConvoMem run in this repository. Similar architecture does not justify predicting a score near 92.9%. An index can avoid rereading an entire history, but query cost is not guaranteed to stay flat as the corpus grows. A matched run would need the exact subset, output contract, reader, judge, and cost accounting.

## LoCoMo: retrieval and QA were mixed here too

The MemPal rows below are published retrieval results. Memori's 81.95% is instead answer accuracy, confirmed by [Memori's primary results page](https://memorilabs.ai/docs/memori-cloud/benchmark/results/). Each row names its own metric; the values are as reported.

| System / mode | Published score | Notes |
|---|---|---|
| MemPal hybrid v5 + Sonnet rerank | 100% | "structurally guaranteed (top-k > sessions)" — needs caveat |
| MemPal bge-large + Haiku rerank | 96.3% | top-15, R@10 |
| Memori | 81.95% QA accuracy | [LLM-judged answers](https://memorilabs.ai/docs/memori-cloud/benchmark/results/), not R@10 |
| MemPal hybrid v5 (no rerank) | 88.9% | top-10 |

MemPal's [own caveat](https://github.com/MemPalace/mempalace/blob/main/benchmarks/BENCHMARKS.md#locomo-100--a-separate-caveat) says the top-50 candidate budget exceeds the 19–32 sessions in each conversation. Candidate coverage is then automatic. A final ranked or answered result can still require work, but that setup does not demonstrate selective retrieval from a large history.

No gbrain LoCoMo result is published here. The graph may be useful when a question follows explicit relationships, but that is a hypothesis for this dataset, not a score. The 88.9% retrieval result and 81.95% answer result cannot establish a seven-point victory for one system over the other.

## Saving memory: HaluMem and Cat 35

[HaluMem](https://arxiv.org/html/2511.03506) evaluates memory extraction, updating, and answering. Its Table 3 gives these Medium-corpus extraction results, checked September 9:

| System | Extraction recall | Corpus | Source |
|---|---|---|---|
| Mem0 | 42.9% | HaluMem-Medium (Table 3) | arXiv 2511.03506 |
| Supermemory | 41.5% | HaluMem-Medium (Table 3) | arXiv 2511.03506 |

Gbrain's [Cat 35](benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md) asks what survives when an agent transcript becomes a readable page. The latest published candidate reached 88.1% judged salient-content recall (74.9% when the judge's quoted evidence must actually appear in the page, recomputed September 28, 2026; tuned on the same corpus), 82.7% mechanical quote fidelity, and 1.2% distraction leakage. Human judge calibration is pending. It is a different corpus and task from HaluMem, so the numeric difference has no comparative direction.

The useful common lesson is that material can be lost or distorted before search begins. [SummHay](https://arxiv.org/abs/2407.01370) is another relevant coverage-and-citation protocol; its historical 56.1 human joint score is also a different task. We do not claim that gbrain is the only system with a measured write path, or that a good read-path QA result tells us extraction is lossless.

## PrecisionMemBench: returning fewer distractions

[PrecisionMemBench](https://github.com/tenurehq/precisionmembench) has 35 stored beliefs, 77 single-query cases, and 12 session cases. Gbrain's published runs cover the 77 single-query cases. The upstream scorer returns null for some metrics, so reported means use metric-specific denominators.

The table below preserves the September 1 source snapshot, with gbrain's own rows replaced by the September 9 corrected run. Two local May gbrain rows (0.582 and 0.075) used a seeding defect: four superseded beliefs were hidden using ground-truth metadata unavailable to other providers. They are invalid and listed in [corrections](corrections.md).

The corrected rows use this repository's wrapper around the upstream scorer on the 77 single-query cases, with all 35 beliefs indexed live. Their mean precision counts only cases where upstream returns a non-null precision (66 of 77 for tight adaptive with reranking, 70 of 77 for broad hybrid, 49 of 77 for keyword). The upstream rows come from the upstream README and may use different denominators. Latencies were measured on different machines and are not comparable across rows.

| System | Mean precision (single-turn) | p50 | Source |
|---|---|---|---|
| tenure (author's belief store) | 1.00 | 9.8ms | [upstream README](https://github.com/tenurehq/precisionmembench), accessed 2026-09-01 |
| gbrain tight adaptive + Voyage rerank, corrected 2026-09-09 | 0.5859 (66 non-null cases; recall 0.8250) | 373ms | [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) |
| gbrain tight adaptive, corrected 2026-09-09 | 0.5333 (65 non-null cases; recall 0.7320) | 229ms | [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) |
| gbrain broad hybrid, corrected 2026-09-09 | 0.0565 (70 non-null cases; recall 0.9884) | 214ms | [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) |
| gbrain keyword, corrected 2026-09-09 | 0.1361 (49 non-null cases; recall 0.1744) | 2ms | [September 9 refresh](benchmarks/2026-09-09-retrieval-refresh.md) |
| supermemory | 0.22 | 69ms | upstream README, accessed 2026-09-01 |
| yourmemory / agentmemory | 0.17 | 313ms / 82ms | upstream README, accessed 2026-09-01 |
| atomicmemory | 0.15 | 71ms | upstream README, accessed 2026-09-01 |
| gbrain (author's own integration) | 0.14 | 544ms | upstream README, accessed 2026-09-01; see note below |
| zep | 0.09 | 124ms | upstream README, accessed 2026-09-01 |
| vector baseline | 0.09 | 72ms | upstream README, accessed 2026-09-01 |
| mem0 | 0.06 | 65ms | upstream README, accessed 2026-09-01 |

The [September 9 corrected run](benchmarks/2026-09-09-retrieval-refresh.md) indexes all 35 beliefs live. Broad hybrid recorded precision 0.0565 and recall 0.9884, with or without reranking. Tight adaptive limits recorded 0.5333 / 0.7320 without reranking and 0.5859 / 0.8250 with it. Keyword search recorded 0.1361 / 0.1744. All five runs completed 77 cases with zero execution errors.

Mean recall has 43 non-null cases per arm. Mean precision has 49 / 70 / 70 / 65 / 66 non-null cases for keyword, hybrid, hybrid+rerank, tight adaptive, and tight adaptive+rerank respectively. Active passes were 5 / 0 / 0 / 25 / 29 out of 43; full case passes were 34 / 7 / 7 / 38 / 41 out of 77. The [detailed report](benchmarks/2026-05-29-precisionmembench.md) explains the structural cases and the old leak.

The tight configuration returns at most one entity result and one result for other query intents. Its precision gain costs recall. That can suit “What is my current database preference?” and fail “Which people work on infrastructure?” Broad hybrid's near-complete recall is useful, but its noise is a real weakness under a search contract that expects a precise set.

The upstream README still lists tenure at 1.00 precision, supermemory at 0.22, and its own gbrain integration at about 0.14 precision / 0.17 recall. The latter is a separate integration, closer in outcome to this repository's keyword path; matching rounded scores does not establish that the implementations are identical. The old May supermemory 0.43 / 819 ms comparison is not the upstream row checked September 1 or September 9. We make no current #2 or cross-provider latency claim from those mixed runs.

## BEAM: a matched head-to-head with a memory-bank server

The [memory proof wave](benchmarks/2026-10-09-memory-proof-wave-sealed-results.md) ran gbrain and `memory-bank`
(identity in [the systems table](#systems-in-the-open-source-comparison)) through the same audited harness, with the
same reader (`gemini-3.8-flash`), judge (`gemini-3.5-flash`) and 8,000-token context target, on sealed BEAM
conversations neither side tuned on. gbrain ran its freeze build `d7467d1cf` (0.60.95.0, an ancestor of the pin) with
opt-in fact extraction plus its page query; `memory-bank` ran its best supported mode (extracted facts plus raw chunks)
with knobs fitted on dev.

| Arm (sealed BEAM 100k, 500k and 1M; 1,080 questions) | Graded accuracy | Cost per correct answer at 20 reads per conversation |
|---|---:|---:|
| gbrain, pages plus extracted facts | 0.670 | $0.0599 |
| `memory-bank`, facts plus raw chunks | 0.644 | $0.0948 |
| gbrain, pages only (secondary) | 0.623 | $0.0258 |

The preregistered outcome is `ahead` (+2.64 points, one-sided 95% bounds +0.90 and +4.41). At 200 reads per stored
conversation the cost edge is gone (ratio 1.01). `memory-bank` keeps an edge on event ordering (−7.9 points for gbrain)
and temporal reasoning (−6.9). On the descriptive LongMemEval-S rows it scores 84.5% against 80.3% for gbrain's pages
only and 69.8% for gbrain with facts, and on LoCoMo10 83.3% against 85.0% and 93.3%. A later head (`d7d7686de`) was checked
equivalent in retrieval on public dev conversations; the sealed set was not rerun.

## Joining duplicate records: a matched stress test

The [duplicate-finder head-to-head](benchmarks/2026-11-18-entity-dedupe-h2h.md) gives gbrain and four memory
systems the same 2,106 synthetic pages. At `0a008fe5`, gbrain's proposed tier links 360 of 676
different-entity pairs. That's fewer than the automatic tiers of `ext-extract-first` (422),
`ext-memory-bank` (423) and patched default `ext-graph-pipeline` (438), within the recall margin across
the two types combined. The company-only comparisons don't clear both tests. The temporal-graph system
finds more duplicates, and the tuned pipeline makes fewer false merges with more unresolved pages. The
report separates suggested links from applied links; the rates are for planted hard cases, not field rates.

gbrain is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a
former president of Y Combinator. Garry Tan runs Y Combinator. ([Disclosures](disclosures.md))

## Adding a comparison that an engineer can use

Record the question the benchmark asks, dataset revision and subset, result budget and unit, model and software versions, score definition and denominator, error handling, and whether results were selected after inspecting test failures. Link the primary source with an access date. Keep changed results as dated entries so readers can tell a new run from a corrected label.

A causal explanation needs a controlled change. If two systems use different models and chunking, report the observed difference without assigning it to one component. If gbrain has not run the benchmark, say so. The purpose of this page is to help choose the next useful experiment and the right configuration, not to manufacture one leaderboard from incompatible scores.

## Systems in the open-source comparison

The [open-source memory shootout](plans/2026-10-05-oss-memory-shootout/PLAN.md) names each system by its kind.
This table is the one place that maps a label to its project; the preregistrations, the manifests, the capability
records, the receipts and the reports link here instead of naming projects, versions, licenses or upstream links.

| Label | Kind | Project | Version and upstream identity | License | Upstream | Vendor benchmark code | Former ids and names |
|---|---|---|---|---|---|---|---|
| `temporal-graph` | a temporal knowledge-graph library | Graphiti (the open-source library, not Zep Cloud) | `graphiti-core` 0.30.2 (tag `v0.30.2`, commit `eaa4128681bc53487138a4bbc22d58336ebe70d2`), Neo4j 5.26.2; vendor MCP server `mcp-v1.1.0` (commit `11538f6d45561bcce9a4400b374fb2dc533dccb6`), whose pyproject declares `graphiti-core[falkordb]>=0.30.1` | Apache-2.0 | [getzep/graphiti](https://github.com/getzep/graphiti) | [getzep/zep-papers@4b7f26c](https://github.com/getzep/zep-papers/tree/4b7f26cc76cca20743314ba9acb8c2cb6adc42f6/kg_architecture_agent_memory/locomo_eval): `zep_locomo_ingestion.py` and `zep_locomo_search.py`, written for the Zep Cloud client | id `graphiti`; campaign parameter `graphiti_beam_recipe`; capability key `graphiti_recipe` |
| `graph-pipeline` | a knowledge-graph pipeline | Cognee | `cognee` 1.6.2 (tag `v1.6.2`, commit `ba3631f2ed363a6ea50d649c34c56885af6b36fe`); vendor MCP server `cognee-mcp` 0.5.6 | Apache-2.0 | [topoteretes/cognee](https://github.com/topoteretes/cognee) | [topoteretes/cognee@ba3631f](https://github.com/topoteretes/cognee/tree/ba3631f2ed363a6ea50d649c34c56885af6b36fe): `cognee/eval_framework/beam/local_ingest.py`, `preprocessing/preprocess.py`, `report_artifacts/100k_fixed/beam_hybrid_completion_20_20_qa_v1_config.json` | id `cognee` |
| `extract-first` | an extract-first memory server | Mem0 (open source, not the platform) | `mem0ai[nlp]` 2.2.1, Qdrant 1.19.2; vendor MCP server OpenMemory (being sunset, not used) | Apache-2.0 | [mem0ai/mem0](https://github.com/mem0ai/mem0) | [mem0ai/memory-benchmarks@4b61c5d](https://github.com/mem0ai/memory-benchmarks/tree/4b61c5d31b9c668a12b4f5e78064248a02c82d2b): `benchmarks/locomo/run.py`, `benchmarks/longmemeval/run.py`, `benchmarks/beam/run.py`, `benchmarks/common/mem0_client.py` | id `mem0`; env `MEM0_CHUNK_TURNS` |
| `agent-runtime` | a stateful agent runtime | Letta (Letta Code App Server, local backend) | Letta Code 0.34.4 (`@letta-ai/letta-code@0.34.4`), image `letta/letta:0.34.4@sha256:8ee7fb697e7f08b121a487b48315d45c64b195c12418264b091371c9e8ab3a5c` (OCI revision `f898fda60932b34ddbcfd389ea414515b0a5d272`, tag `v0.34.4` of `letta-ai/letta-code`); CLI `letta` | Apache-2.0 | [letta-ai/letta-code](https://github.com/letta-ai/letta-code) | none | id `letta`; env `LETTA_APP_SERVER_PORT`, `LETTA_WS_TOKEN_FILE` |
| `markdown-notes` | a Markdown notes server | `markdown-notes` / `ext-markdown-kb` | `markdown-notes` 0.23.2 (tag `v0.23.2`, commit `c0bd87c6d5a4a58034b1d6c8c5018e443b0bd048`) | copyleft, run unmodified, no vendor code copied | pinned via bundle lockfile (`docs/comparison-systems/ext-markdown-kb/uv.lock`) | pinned `ext-markdown-kb` benchmark reference at `c0bd87c` (`converters/locomo_to_corpus.py`, `providers/bm_local.py`, `scoring/qa.py`; no vendor code copied) | pre-A6 id and env names recorded in frozen receipts (see [rename-a6b.json](benchmarks/2026-10-06-oss-memory-shootout/rename-a6b.json)) |
| `memory-bank` | a memory-bank server | Hindsight | server 0.10.2 (tag `v0.10.2`, commit `5fc4ce20917b916240cef27c212c387a177f115b`) and `hindsight-client` 0.10.2; image `ghcr.io/vectorize-io/hindsight:0.10.2@sha256:d1840062a5b79940ab7a9f4809ceb90fc776d4ad737cd9329e9b5836cc64ab70` | MIT | [vectorize-io/hindsight](https://github.com/vectorize-io/hindsight) | [vectorize-io/agent-memory-benchmark@f618ed7](https://github.com/vectorize-io/agent-memory-benchmark/blob/f618ed7b1f0eb9cad7b42e876f91a42f0eadb150/src/memory_bench/memory/hindsight.py): provider `hindsight-http`, the code `hindsight-system-evals` runs; `vectorize-io/hindsight-benchmarks@55c51f1d6e2477ee69c0a730a80b96a1596ff475` scores extraction LLMs directly and is not used | id `hindsight`; env `HINDSIGHT_LLM_PROVIDER`, `HINDSIGHT_URL`; Postgres user and database `hindsight` |

Versions are the pins of the 2026-10-06 preregistrations. Each label's shim lives in `eval/systems/<label>/`, with its
capability record, lock file and pilot notes. A capability record or receipt field that reads
`see comparison-systems table: <label>` held the upstream identity in this row's version and benchmark-code columns;
any commit or digest it kept is the same value.

**Former ids and names** are what the harness used until amendment A6 (ids) and A6b (environment variables, the
capability key and the Postgres credentials), both on 2026-10-08. An earlier cell, lease or result id is the current
one with the label replaced by the former id (`extract-first-common-locomo-r1-a2-7c50fc54` carried the extract-first
former id in place of `extract-first`). Ledger entries and logs written before A6 use the former ids; logs written
before A6b use the former environment variable names. The hashes of every file A6b changed, before and after, are in
[rename-a6b.json](benchmarks/2026-10-06-oss-memory-shootout/rename-a6b.json).

## Changelog

### 2026-12-07: Coded alias and capability record wording for `ext-markdown-kb`

The scoreboard pin table, open-source comparison table, and `docs/comparison-systems/ext-markdown-kb/` bundle prose now
refer to the Markdown notes comparator only by its coded aliases (`ext-markdown-kb` / `markdown-notes`) with its
pinned release (`0.23.2`, tag `v0.23.2`, commit `c0bd87c6d5a4a58034b1d6c8c5018e443b0bd048`) and status
("copyleft, run unmodified, no vendor code copied"). The `uv.lock` pin (`90b883f1`) is unchanged; the bundle
`capability.json` hash moves from `4e95f8ef` to `ee6f886b`. Because `Dockerfile`, `docker-compose.yml`, `pyproject.toml`,
`shim.py`, and `capability.json` are hashed by `eval/runner/q1/reuse-check.ts` (`BUNDLE_FILES`), `ext-markdown-kb` rows
measured before this commit are no longer reusable under `q1/reuse-check` and a future Q1 wave would re-measure them.
Earlier published Q1 and shootout rows keep the hashes their runs recorded.

### 2026-11-23: Security fixes in six bundle locks

[gbrain-evals#594](https://github.com/garrytan/gbrain-evals/pull/594) moves the pin table's six external bundles to
locks with patched releases of the packages [gbrain-evals#433](https://github.com/garrytan/gbrain-evals/pull/433) raised
in the `eval/systems` shims, each relocked with the uv version its own Dockerfile pins. Five of the six are now
byte-identical to their `eval/systems` shim's lock. The comparator lock in `eval/harness-provider/comparator.lock.json`
raises `aiohttp` and `certifi` the same way; its hash is part of each comparator cell's identity, so comparator cells
launched after this change get new cell ids, while published comparator receipts keep `49a0e4f3`. Earlier campaigns ran
on the old hashes, and their published rows and the Q1 build labels keep them.

| Kind id | Lock (old to new) | Capabilities (old to new) |
|---|---|---|
| `ext-extract-first` | `9777b7a8` to `9c32b495` | `0acaff3a`, unchanged |
| `ext-memory-bank` | `f54d89df` to `29b875e0` | `23a033f4` to `555bd444` |
| `ext-graph-pipeline` | `59af44d5` to `bdfac8b6` | `e00e4600` to `86e4ca8e` |
| `ext-temporal-graph` | `4ce9b216` to `6894bade` | `0ae56345` to `f1c8d049` |
| `ext-markdown-kb` | `e1a14a19` to `90b883f1` | `4e95f8ef`, unchanged |
| `ext-verbatim-session` | `e2e066bf` to `b377f876` | `ffd48dae`, unchanged |
| comparator (`eval/harness-provider/comparator.lock.json`) | `49a0e4f3` to `ab29df62` | none |

### 2026-11-21: gbrain on Redis's open LongMemEval harness

The LongMemEval source table adds gbrain v0.60.752.0's [result on Redis's open harness](benchmarks/2026-11-20-longmemeval-redis-harness.md),
under Redis's row: 79.2% task-averaged with the same gpt-4o reader and judge, against Redis's published 86.14%. One
published aggregate and no paired outputs on Redis's side, so this is a level-of-result comparison, not a ranking.

### 2026-11-20: Add the duplicate-record comparison

The comparisons page adds the [counted duplicate-finder test](https://github.com/garrytan/gbrain-evals/commit/13ccd7f59ef9aa3f6e1a815464fe25560ec88fd8) to separate entity merging
from retrieval and point readers to the exact versions, settings and observed errors.

### 2026-11-20: Redis's published LongMemEval row

Added Redis Agent Memory's published LongMemEval-S answer accuracy (86.14% task-averaged, gpt-4o reader and judge) to
the LongMemEval source table, with the commit of its results file and of the open harness that produced it, because a
[preregistered run](benchmarks/2026-11-20-longmemeval-redis-harness-preregistration.md) puts gbrain through that same
harness. No comparison changed.

### 2026-11-16: The pin is linked, not named

The opening and the LongMemEval section link [the pin](gbrain-under-test.md#the-pin) instead of naming `6ce7195b4`
(v0.60.733.0), so a re-pin no longer changes this page. No comparison changed.

### 2026-11-16: Re-pin to gbrain `6ce7195b4`

The pin named in the opening and in the LongMemEval section changed from `d253ec0ff` (v0.60.623.0) to `6ce7195b4`
(v0.60.733.0), gbrain's newest release. No comparison on this page was rerun, and every row keeps its measurement date
and commit.

### 2026-11-09: Re-pin to gbrain `d253ec0ff`

The pin named in the opening and in the LongMemEval section changed from `62637c96a` (v0.60.557.0) to `d253ec0ff`
(v0.60.623.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-11-03: Re-pin to gbrain `62637c96a`

The pin named in the opening and in the LongMemEval section changed from `311a83bbe` (v0.60.553.0) to `62637c96a`
(v0.60.557.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-11-02: Re-pin to gbrain `311a83bbe`

The pin named in the opening and in the LongMemEval section changed from `a131fb20e` (v0.60.549.0) to `311a83bbe`
(v0.60.553.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-11-02: Re-pin to gbrain `a131fb20e`; one sentence per line

The pin named in the opening and in the LongMemEval section changed from `ca1281a2e` (v0.60.542.0) to `a131fb20e`
(v0.60.549.0). Those two paragraphs now put each sentence on its own line, so an edit to one sentence no longer
conflicts with an edit to another; they render the same. No comparison on this page was rerun, and every row keeps its
measurement date and commit.

### 2026-11-02: Re-pin to gbrain `ca1281a2e`

The pin named in the opening and in the LongMemEval section changed from `3ec766c40` (v0.60.531.0) to `ca1281a2e`
(v0.60.542.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-11-01: Invalid rows move to the corrections page; changelog order

gbrain-evals #241. Three invalid gbrain rows leave the current-state tables for [corrections](corrections.md): the
LongMemEval QA row for gbrain v0.48.4.0 (86.6%, 433/500, invalid since September 28 because the answer model saw
`answer_` evidence-session ids) and the two struck-through May PrecisionMemBench rows (tight adaptive 0.582 and
hybrid 0.075, invalid because of the seeding defect). The opaque-id QA row now names the invalid figure it replaces
instead of "the row above", and the PrecisionMemBench paragraph says where the May rows went. The 2026-10-07 entry
"Systems in the open-source comparison" moves below the 2026-10-08 entries so this changelog runs newest first. No
number on this page changed.

### 2026-10-31: Re-pin to gbrain `3ec766c40`

The pin named in the opening and in the LongMemEval section changed from `7a6bdd357` (v0.60.454.0) to `3ec766c40`
(v0.60.531.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-10-25: Re-pin to gbrain `7a6bdd357`

The pin named in the opening and in the LongMemEval section changed from `6e1086492` (v0.60.324.0) to `7a6bdd357`
(v0.60.454.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-10-20: Re-pin to gbrain `6e1086492`

gbrain-evals v0.10.124. The pin named in the opening and in the LongMemEval section changed from `f717b1a5b`
(v0.60.299.0) to `6e1086492` (v0.60.324.0). No comparison on this page was rerun, and every row keeps its measurement
date and commit.

### 2026-10-18: Re-pin to gbrain `f717b1a5b`

gbrain-evals v0.10.123. The pin named in the opening and in the LongMemEval section changed from `77cf8e111` (v0.60.169.0)
to `f717b1a5b` (v0.60.299.0). No comparison on this page was rerun, and every row keeps its measurement date and commit.

### 2026-10-12: Builds the Q1 scoreboard measured

New subsection under the pin table: the build label each Q1 scoreboard row carries (gbrain `f05943e6`, 0.60.138.0,
for every sealed and public row; `7aa2caa0`, 0.60.106.0, for the found-and-fixed appendix; external kinds by bundle
lockfile and capability-record hash), so the report can label builds without naming products. No pin changed.

### 2026-10-11: Re-pin to gbrain `77cf8e111`; BEAM head-to-head

gbrain-evals v0.10.76. The pin named in the opening changed from `8a3eedeac` (v0.60.126.0) to `77cf8e111` (v0.60.169.0),
which contains the memory proof wave (gbrain #6066). A new section reports its matched, preregistered head-to-head with
`memory-bank` on sealed BEAM ([re-pin report](benchmarks/2026-10-11-wave14-repin.md)); the page had no BEAM comparison.

### 2026-10-09: Re-pin to gbrain `8a3eedeac`

gbrain-evals v0.10.59. The pin named in the opening changed from `fc548317f` (v0.60.122.0) to `8a3eedeac` (v0.60.126.0). No
comparison row changed.

### 2026-10-08: Re-pin to gbrain `fc548317f`

gbrain-evals v0.10.53. The pin named in the opening and in the LongMemEval installed-dependency note changed from `61624308b` (v0.60.120.0) to `fc548317f` (v0.60.122.0). No comparison row changed.

### 2026-10-08: Re-pin to gbrain `61624308b`

gbrain-evals v0.10.51. The pin named in the opening and in the LongMemEval installed-dependency note changed from `a865f8f` (v0.60.104.0) to `61624308b` (v0.60.120.0). No comparison row changed.

### 2026-10-08: Upstream identities move into the systems table (A6b)

The systems table gains the upstream identities that the capability records and receipts used to carry (package pins
with commits, vendor images with digests, vendor MCP servers, vendor benchmark code) and the former environment
variable names, capability key and Postgres credentials that amendment A6b replaced. Those records now point here.
The paragraph under the table no longer names a project outside the table. No number changed.

### 2026-10-08: Systems in the open-source comparison and their matched results

Added the table that maps the open-source shootout's kind labels (`temporal-graph`, `graph-pipeline`,
`extract-first`, `agent-runtime`, `markdown-notes`, `memory-bank`) to their projects, versions, licenses and upstream
repositories, and the matched results from [the comparison report](benchmarks/2026-10-06-oss-memory-shootout.md). The
shootout's code, manifests, results and preregistrations now use the labels and link here.

### 2026-10-07: Systems in the open-source comparison

Added the table that maps the open-source shootout's kind labels (`temporal-graph`, `graph-pipeline`,
`extract-first`, `agent-runtime`, `markdown-notes`, `memory-bank`) to their projects, versions, licenses and upstream
repositories. The shootout's code, manifests, results and preregistrations now use the labels and link here.

### 2026-10-07: Re-pin to gbrain `a865f8f`

gbrain-evals v0.10.37. The pin named in the opening and in the LongMemEval installed-dependency note changed from `c5fb0201` (v0.60.95.0) to `a865f8f` (v0.60.104.0). No comparison row changed.

### 2026-10-07: The matched-reader link on the release retrieval

gbrain-evals v0.10.37. Context for the vendor rows that used `gpt-5.4`: on gbrain's reranked retrieval from `a7cb37b` (2026-09-29), `gpt-5.4` at medium reasoning with LongMemEval's official prompt answered 460 of 500 (official judge), against 447 of 500 on the reranker-off retrieval of 2026-10-04 ([reader replay](benchmarks/2026-10-07-longmemeval-w10b-reader-replay.md)). Judges and retrieval budgets still differ from the vendor rows, so no row of the comparison table changed.

### 2026-10-06: Re-pin to gbrain `c5fb0201`

gbrain-evals v0.10.37. The pin named in the opening and in the LongMemEval installed-dependency note changed from `739e5cc` (v0.60.46.0) to `c5fb0201` (v0.60.95.0). No comparison row changed.

How this page changed, newest first. Measurement history lives in the dated reports and in
[CHANGELOG.md](../CHANGELOG.md).

### 2026-10-06: Kind-to-product table and install bundles for the head-to-head scoreboard

Adds "Systems in the head-to-head scoreboard": the kind ids the scoreboard and README use, mapped to products, pinned
packages and vendor benchmark code, with a machine-readable pin table. The install bundles that had lived under
`eval/systems/<product>/` on the open-source comparison branch now sit beside this page as
`docs/comparison-systems/<kind>/`, so product names appear only here (the name guard, `eval/runner/name-guard.ts`,
enforces it).

### 2026-10-05: Restructured as a current-state page with this changelog

gbrain-evals v0.10.23. The "Updated September 9, 2026" line becomes a statement of the pin and of when external sources were last checked. The opening evidence paragraph leads with the opaque-id retrieval recount (451/470) and current answer results (439/500, 453/500, `gpt-5.4` 447/500) instead of the September 6 figures. Sentences that described earlier versions of this page (the wrong 442/450 count, the withdrawn causal claim about embedders, the unsubstantiated ContextFit gold-ID allegation, the mislabeled ByteRover version and the R@10 header on LoCoMo) now state the current position only; the history of those fixes is in the entries below. The answer-quality section leads with the leak-free result before explaining why 86.6% is invalid.

### 2026-10-04: Re-pin to gbrain `739e5cc`

[`bf5fa53`](https://github.com/garrytan/gbrain-evals/commit/bf5fa53). The installed-dependency note in the LongMemEval section changed from gbrain master `109b992` (v0.60.37.0) to `739e5cc` (v0.60.46.0), the agent-first operator wave. The September 6 measurement and its pin stay as they were.

### 2026-10-04: Opaque-id recount and a frontier-reader QA row

[`6bc98aa`](https://github.com/garrytan/gbrain-evals/commit/6bc98aa). The October 4 opaque-session-id follow-ups were added as dated annotations beside the published numbers, which stay in place:

- The September 6 retrieval paragraph gained the recount at gbrain `109b992`: 434/470 strict and 463/470 any-hit without the reranker, 451/470 and 470/470 with it (+23/−6 paired). The page says the published numbers are confirmed.
- The LongMemEval table gained a row for a `gpt-5.4` reader over gbrain v0.60.37.0 retrieval: 89.4% (447/500), 448/500 under the official `evaluate_qa.py` judge, against 430/500 for GPT-4o on identical prompts (paired +33/−16, exact McNemar p = 0.021). It notes the same reader model as Zep's 90.2% and Memoria's 84.97% but claims no ranking.
- The autocut and expansion paragraph gained the recount: autocut on 384/470 against 451/470 off, but expansion without reranking 436/470 (budget 0.25: 435/470), level with plain hybrid at 434/470. The page now says the September 6 expansion losses do not reproduce at current gbrain with opaque ids.

### 2026-10-03: Re-pin to gbrain `109b992`

[`f321afb`](https://github.com/garrytan/gbrain-evals/commit/f321afb). The installed-dependency note changed from gbrain master `48ed5e8` (v0.60.32.0) to `109b992` (v0.60.37.0), fix wave 8 and Foundations 1.

### 2026-10-02: Re-pin to gbrain `48ed5e8`

[`c8350c5`](https://github.com/garrytan/gbrain-evals/commit/c8350c5). The installed-dependency note changed from gbrain master `d44296c` (v0.60.30.0) to `48ed5e8` (v0.60.32.0), fix wave 7.

### 2026-10-02: Re-pin to gbrain `d44296c`

[`adffe95`](https://github.com/garrytan/gbrain-evals/commit/adffe95). The installed-dependency note changed from gbrain master `3a284ae` (v0.60.26.0) to `d44296c` (v0.60.30.0), fix waves 5 and 6.

### 2026-10-01: Re-pin to gbrain `3a284ae`

[`f94e98d`](https://github.com/garrytan/gbrain-evals/commit/f94e98d), gbrain-evals v0.10.5. The installed-dependency note changed from gbrain master `6c8373c` (v0.60.13.0) to `3a284ae` (v0.60.26.0), as part of the eval-category wave release.

### 2026-09-30: Re-pin to gbrain `6c8373c`

[`1ec19a2`](https://github.com/garrytan/gbrain-evals/commit/1ec19a2), gbrain-evals v0.10.2. The installed-dependency note changed from gbrain master `608a174` (v0.60.10.0) to `6c8373c` (v0.60.13.0).

### 2026-09-29: QA leak notice, opaque-id QA row and corrected PrecisionMemBench rows

[`88d0b19`](https://github.com/garrytan/gbrain-evals/commit/88d0b19), gbrain-evals v0.10.1.

- The 86.6% (433/500) September 6 answer-accuracy result is now marked invalid in the intro, the table row and "Answer quality depends on the reader too": on September 28 the team found the answer model saw raw session ids, and only evidence sessions have ids starting with `answer_`.
- A new table row records the leak-free September 29 re-run at gbrain v0.59.13.0: 87.8% (439/500) with the house reader and 86.0% (430/500) with a GPT-4o reader on the same sessions (paired +21/−30, p = 0.26). The reader paragraph adds that cutting the reader to five chunks dropped a fixed subset from 89/100 to 65/100.
- The pin sentence now separates the measured commit `2efaaf8f` (receipts from `fd7e7fd9`) from the installed gbrain master `608a174` (v0.60.10.0).
- The Cat 35 sentence adds 74.9% salient recall when the judge's quoted evidence must appear in the page (recomputed September 28).
- The PrecisionMemBench table gained four corrected September 9 gbrain rows (tight adaptive + rerank 0.5859, tight adaptive 0.5333, broad hybrid 0.0565, keyword 0.1361, each with its non-null case count and recall). The two May rows (0.582, 0.075) are now struck through as invalid. A new paragraph explains the per-metric denominators and that latencies come from different machines.

### 2026-09-09: Rewrite as a guide to comparing different measurements

[`9238ec8`](https://github.com/garrytan/gbrain-evals/commit/9238ec8), gbrain-evals v0.8.0. The page was retitled "Comparing memory systems without comparing different things" and rewritten in plain prose. The source tables stay, with corrections, but the per-benchmark "vs gbrain" win/loss analyses and the "What gbrain master ships" summary were removed.

- New sections: "Four questions hidden inside the word recall" (any-hit, strict all-hit, returned-set precision and answer accuracy, plus what K counts), "What the closest retrieval comparisons tell us", "Answer quality depends on the reader too" and "What gbrain's other configurations teach us".
- The headline evidence became the September 6 numbers (449/470 strict, 86.6% QA) and the September 9 PrecisionMemBench refresh (tight adaptive + rerank 0.5859 precision, 0.8250 recall).
- Corrections after a September 9 re-check: the MemPal held-out count changed from 442/450 to 443/450; the claim that embedding quality explains gbrain's lead over MemPal was dropped as untested; the unverified gold-id prefix allegation against ContextFit was removed and replaced by a narrower `question_type` routing caveat; ByteRover's 92.8% and 92.2% were relabeled as earlier runs; Memori's LoCoMo 81.95% was relabeled as QA accuracy, not R@10; the ConvoMem section now notes that the source ran 50 questions per category.
- The May PrecisionMemBench gbrain rows are now called invalid because of a seeding defect, not upper bounds.

### 2026-09-06: September 6 ranker-wave numbers and first gbrain QA row

[`1816017`](https://github.com/garrytan/gbrain-evals/commit/1816017), gbrain-evals v0.7.0. The current pin moved from v0.48.2.0 (`5cfb84f1`) to v0.48.4.0 (`2efaaf8f`). The gbrain retrieval headline moved from 95.32% (448/470) reranker on and 93.19% (438/470) off to 95.53% (449/470) and 93.40% (439/470), measured September 6 with autocut off. The gbrain rows note was rewritten around the ranker wave: the old default with autocut 0.35 scored 80.64% (379/470), released `tokenmax` 92.77% (436/470), expansion without reranking 54.26% (255/470), and the new `search.expansion_variant_budget` knob recovered it only to 83.83% (394/470). The table gained gbrain's first judged QA row, 86.6% (433/500) with a claude-sonnet-4-6 reader and gpt-4o judge, with no vendor comparison claimed.

### 2026-09-02: LongMemEval re-run at v0.48.2.0 and strict recomputations of competitor rows

[`4ceb7f9`](https://github.com/garrytan/gbrain-evals/commit/4ceb7f9), gbrain-evals v0.6.1.

- The current pin moved from v0.47.8.0 to v0.48.2.0 (`5cfb84f1`). The intro now describes the `voyage:rerank-2.5` reranker as on by default in `balanced` and `tokenmax` (it had said reranking was off by default), and states the new headline: 95.32% official `recall_all@5` (448/470) reranker on, 93.19% (438/470) off. They replace the resolved 83.40% figure in the metric key. The section heading now names the cleaned Sept-2025 dataset revision.
- New "our recomputation" rows give strict `recall_all@5` from MemPalace's committed per-question files: 90.0% (423/470) LLM rerank, 88.7% (376/424) held-out, 85.7% (403/470) raw. The published MemPal rows were relabeled as any-hit.
- The table added rows for agentmemory, the LongMemEval paper's `_m` baselines, MemCog, Zep, Hindsight, ByteRover, an independent Mem0 run (49.00%), and expanded Mastra, Supermemory, Memoria and Mem0 rows. Stella, Contriever and BM25 became one paper row.
- The gbrain rows note now carries all five arms with per-type counts (including hybrid+expansion at 54.89%, 258/470). ContextFit gained a gold-label leakage caveat.
- The "vs gbrain" analysis was rewritten against two yardsticks (95.32% and 93.19%). It now says the lead over MemPal raw is not from the keyword arm, because pure vector scores 93.8%.
- Elsewhere, the Cat 35 61.5% fix-wave history was trimmed to the 88.1% result, and the PrecisionMemBench caveat was reworded as current state. The source list gained entries for the new rows, the official evaluator code, the cleaned dataset and the MemPalace result files.

### 2026-09-01: Outside-review remediation: new competitor rows and PrecisionMemBench

[`29e9ac9`](https://github.com/garrytan/gbrain-evals/commit/29e9ac9), gbrain-evals v0.6.0.

- MemPalace's 96.6% is now settled as any-hit, citing arXiv 2604.21284. Its "vs gbrain" bullet now compares 97.66% against 96.6% on the same variant.
- New LongMemEval rows: ContextFit token-native (84.3% All@5) and embedding fusion (87.45% All@5), Lethe v1 (93.8%), Memoria (88.78% QA), Mem0 April 2026 (per-type QA) and ContextFit fusion QA (84.8%), each with a "vs gbrain" bullet. A ContextFit comparability caveat explains their own harness and cleaned dataset.
- The HaluMem analysis corrected the Cat 35 distractor leakage from zero to 1.2% (1/86). The zero figure belonged to the superseded 61.5% run.
- A new PrecisionMemBench section adds the upstream leaderboard, gbrain adaptive at 0.582 and default hybrid at 0.075 as upper bounds after the `superseded_by` leak fix, the upstream author's own gbrain row (0.14), and a note that the 0.43 supermemory row no longer appears upstream. Sources were added for each new row.

### 2026-08-31: LongMemEval erratum resolved at 83.40%

[`91d2af8`](https://github.com/garrytan/gbrain-evals/commit/91d2af8), gbrain-evals v0.5.1. The metric key now records that the any-hit erratum is resolved from the original May rows: gbrain's official `recall_all@5` is 83.40% (n=470) beside the reconciled 97.60% any-hit. The gbrain rows note gained the strict figures (83.4% hybrid, 84.3% hybrid+expansion, 79.4% vector, 10.6% keyword). A new warning says competitor rows do not state their variant.

### 2026-08-31: "vs gbrain" analyses and the any-hit erratum

[`bd5ba0d`](https://github.com/garrytan/gbrain-evals/commit/bd5ba0d), gbrain-evals v0.5.0 (BrainBench v0.3.0 in the commit subject). The eval-suite audit changed the page's format and its metric key:

- A format note and a summary of what gbrain master v0.47.8.0 (`2a56b512`) ships were added. Every benchmark section gained a "vs gbrain" block naming the mechanism behind each win or loss, or saying there is no gbrain number and so no claim.
- The LongMemEval metric key was corrected: the official evaluator computes strict `recall_all@k`, and gbrain's rows (97.6% hybrid, 97.4% vector, 19.8% keyword) used a looser any-hit variant, with re-measurement pending.
- The "add a row" guidance now allows the analysis blocks but requires a mechanism for every win and loss, the gbrain version, and no win claims on unrun benchmarks. HaluMem was added to the sources.

### 2026-08-30: HaluMem write-path section

[`d5b94c7`](https://github.com/garrytan/gbrain-evals/commit/d5b94c7), gbrain-evals v0.3.0. A new section added HaluMem (arXiv 2511.03506) as the published write-path benchmark, with Mem0 at 42.9% and Supermemory at 41.5% extraction recall on HaluMem-Medium. The rows are marked as context, not comparable. It named Cat 35 as gbrain's write-path benchmark, which this commit introduced, and SummHay as the planted-gold ancestor.

### 2026-05-24: Remove Hindsight and Mem0 rows

[`9ecc5b2`](https://github.com/garrytan/gbrain-evals/commit/9ecc5b2), gbrain v0.40.6.0 snapshot. The Hindsight 91.4% LongMemEval row, the Mem0 30-45% ConvoMem row and the Mem0 research-page source were removed, along with Hindsight's mention in the reading note. The commit stripped peer-system references from the docs.

### 2026-05-07: Page created

[`55fe214`](https://github.com/garrytan/gbrain-evals/commit/55fe214). Created as a living list of published numbers from memory and retrieval systems on benchmarks gbrain runs. It had LongMemEval `_s` rows (MemPal, Hindsight, Stella, Contriever, BM25, Mastra, Supermemory) with a note separating retrieval recall from QA accuracy, ConvoMem and LoCoMo tables marked as not yet run, a list of checked sources, and rules for adding a row (cite with an access date, keep caveats, stay neutral).
