# Preregistration: Matched End-to-End Real GBrain v0.60.844.0 Memory Scaling Benchmark (GBREAL-279732)

Registered 2026-12-14. Tracking issue: GST-6880 (cross-referencing GST-6832 and GST-6871; strictly separate from GBREADME-279721 / GST-6931). Registry entry: [preregistrations.d/gbreal-279732-2026-12-14.json](preregistrations.d/gbreal-279732-2026-12-14.json). Reference isolated prototype baseline: [2026-12-14-learn-scale-v2.md](2026-12-14-learn-scale-v2.md) (PR #833, frozen execution commit `aca2f6343ae19ebfc2f08c5e83d9c55d34235373`, unchanged). Harness and keyless self-test: [eval/suites/gbreal-scale/cli.ts](../../eval/suites/gbreal-scale/cli.ts).

## Question

When the exact frozen operational histories, natural-language queries, access controls, and deterministic grading of the v2 scaling study (#833) execute end-to-end through actual publicly released GBrain `v0.60.844.0` (`garrytan/gbrain@1e32a911667f843c13bf292b08332520c7e78e05`) on isolated PostgreSQL 16 + `pgvector` stores across 100, 1,000, 10,000, and 100,000 entries, how much of #833's scaling behavior reproduces in shipping GBrain under `--match keyword`, keyless default `query` with native `supersedes` links, and vector + rerank default `query` (`voyage:voyage-4` + `voyage:rerank-2.5`), and where do retrieval versus reader-reasoning failures arise?

## Public lesson

- **If shipping GBrain default `query` (keyless or `voyage:voyage-4` + `voyage:rerank-2.5`) matches or approaches the #833 scaling crossover at 10k-100k with zero ACL/deletion leakage:** We learned that publicly released GBrain `v0.60.844.0` preserves multi-step operational recall up to 100k records on PostgreSQL 16 + `pgvector` without harness-side retrieval shortcuts, while leaving temporal cutoff integrity (Q2) as an independent defect to fix before temporal claims. You should deploy PostgreSQL 16 + `pgvector` with native `supersedes` links and cross-encoder reranking for large operational histories, and avoid relying on `--until` or `search` for strict post-cutoff isolation until the Q2 temporal leak is fixed.
- **If shipping GBrain trails the #833 isolated prototype or fails to achieve a verified scaling crossover at 10k-100k:** We learned that #833's 34/36 score at 100k depends on capabilities not yet shipped in `v0.60.844.0` (specifically automatic 1-hop citation-graph expansion, inline supersession/dispute projections, and IDF/recency-aware lexical ranking), and that real-product scaling bottlenecks appear cleanly in our 2x2 retrieval-versus-reasoning decomposition. You should treat #833's isolated prototype numbers as an engineering target rather than shipping `v0.60.844.0` behavior and prioritize shipping those retrieval repairs plus Q2 temporal cutoff enforcement in `gbrain`.

## Evidence class

Held-out confirmatory product replication of the locked #833 v2 benchmark fixtures on unmodified publicly released `garrytan/gbrain@1e32a911667f843c13bf292b08332520c7e78e05` (`v0.60.844.0`), paired with a separate deterministic Q2 temporal-integrity regression check. Zero tuning on held-out tasks is permitted.

## Build and data

- **Pinned shipping GBrain (Condition 1 and Condition 2):** `garrytan/gbrain@1e32a911667f843c13bf292b08332520c7e78e05`, Git tree `f33211135c1d6849200b74141e7d81d9c10759ee`, tag `v0.60.844.0` (`refs/tags/stable` at freeze, CLI `gbrain 0.60.844.0`). Never uses moving `#stable` or the unrelated 2018 npm `gbrain` package. Source tree verified unmodified (`git status --porcelain` empty) before execution.
- **Database backend:** Isolated PostgreSQL 16 + `pgvector` (`pgvector/pgvector:pg16`), one fresh database and isolated `HOME` directory per `(scale, densityRegime)` fixture, configured strictly via supported GBrain CLI commands (`gbrain init --url`, `gbrain config set`, `gbrain access member add`, `gbrain sources add`, `gbrain import`, `gbrain delete --force --purge`, `gbrain access rule add`, `gbrain embed`, and warm MCP `gbrain serve --stdio-member eng-operator-1 --surface full`). Phase 0's PGLite failure at 10k and 100k is recorded strictly as an observed failure under the tested PGLite configuration pending diagnosis, not as a universal PGLite capacity limit.
- **Unmodified locked v2 fixtures (identical to #833):** Generated deterministically by `eval/suites/learn-scale/generator.ts` (`fixtureVersion: "v2"`, `wave: "main"`, `tasksPerFamily: 3`, `seeds = scale * 31 + (fixed-relevant ? 101 : 202) + 104729`), producing 18 paired tasks per fixture x 2 density regimes = 36 tasks per scale x 4 scales (`100`, `1,000`, `10,000`, `100,000`) = 144 paired tasks (72 history-dependent tasks across `current_fact`, `conflicting_lesson`, `procedural_transfer`; 72 abstention tasks across `deleted_source`, `revoked_access`, `irrelevant_control`). Exact SHA-256 prefixes asserted at startup:
  - `100 / fixed-relevant`: `229a9f8f9f92af85` (82 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 12 `supersedes` links)
  - `100 / constant-proportion`: `239f4d5c53416d68` (82 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 12 `supersedes` links)
  - `1,000 / fixed-relevant`: `f909d23006711453` (982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 12 `supersedes` links)
  - `1,000 / constant-proportion`: `cd541e8808367c7d` (982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 262 `supersedes` links)
  - `10,000 / fixed-relevant`: `78bfd1dcd3546a09` (9,982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 12 `supersedes` links)
  - `10,000 / constant-proportion`: `54dba8f77cace451` (9,982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 2,767 `supersedes` links)
  - `100,000 / fixed-relevant`: `26d2cd3ec21fc347` (99,982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 12 `supersedes` links)
  - `100,000 / constant-proportion`: `e0fcb64258091f7b` (99,982 authorized live alpha pages, 3 isolated beta pages, 3 deleted, 3 revoked, 27,819 `supersedes` links)
- **Strict Q1 vs Q2 isolation:**
  - **Q1 (1,728 live trials):** Executes strictly against physically frozen pre-cutoff PostgreSQL 16 databases (`seq <= cutoffSeq`; zero post-cutoff rows imported) so that Q1 cleanly measures shipping GBrain's scale retrieval and reader utilization without conflation from post-cutoff leakage.
  - **Q2 (separate deterministic regression):** Executes offline against unmodified `v0.60.844.0` on a dedicated PostgreSQL 16 database containing both pre-cutoff and post-cutoff records and post-cutoff `supersedes` links, proving independently whether `query --until` leaks post-cutoff `superseded_by` identifiers/downrank and whether `search` lacks `--until` filtering. Positive Q1 results NEVER compensate for or mask a negative Q2 temporal-integrity finding.
- **Zero harness shortcuts:** Every ingest, index, link projection (native GBrain `## Links` fence verified against expected `supersedes` counts), deletion (`delete --force --purge`), access rule (`access rule add`), embedding (`gbrain embed`), and retrieval (`search` / `query` via warm MCP stdio) executes strictly inside unmodified `v0.60.844.0`. Harness-side re-ranking, answer injection, synthetic transport, direct SQL bypasses, harness-built 1-hop citation expansion, and silent degradation fallbacks are strictly forbidden.

## Four explicitly separated reporting conditions

Every table, JSON receipt, and final report preserves four explicitly separated conditions without conflation:

1. **Condition 1 (Released `v0.60.844.0` default `query` + native `supersedes` links):** Reported as two distinct live arms:
   - `gbrain-v060844-query-keyless`: `gbrain init --no-embedding`, `search.cache.enabled=false`, `search.reranker.enabled=false`, warm MCP `query(limit=6, until=cutoffIso, include_meta=true)` running Postgres FTS + shipping `applySupersedeDownrank` (`0.5x` downrank + `superseded_by` field when returned by GBrain).
   - `gbrain-v060844-query-voyage`: official upgrade `gbrain init --force --embedding-model voyage:voyage-4 --embedding-dimensions 1024`, `gbrain embed`, `search.mode=balanced`, `search.reranker.enabled=true`, `search.reranker.model=voyage:rerank-2.5`, `search.cache.enabled=false`, warm MCP `query(limit=6, until=cutoffIso, include_meta=true)`. Fails closed if `stats.embedded_count !== stats.chunk_count`, `_meta.vector_enabled !== true`, or `_meta.degraded` contains any rerank/vector degradation entry.
2. **Condition 2 (Released `v0.60.844.0` `--match keyword`):** Live arm `gbrain-v060844-keyword`, keyless PG16 store, warm MCP `search(limit=6, match="keyword")` running Postgres FTS `ts_rank` (skipping `applySupersedeDownrank`; `search` also lacks `--until`, documented in Q2).
3. **Condition 3 (Candidate Draft PR #11746 `8905c699a51e`, UNRELEASED):** Never merged with shipping results. Documented from verified Phase 0 offline parity (6/6 cells byte-identical on Markdown search/query, zero duplicate Markdown inference trials) and empirically proven `unsupported` at single-store 100k for opt-in `episodes` (`episodes_limit` 50,000 active-row cap) alongside Phase 0 blocker defects.
4. **Condition 4 (Frozen #833 isolated prototype reference):** Unchanged `isolated-harness-bm25-compact-citation-v1` (`aca2f6343ae1`, 34/36 at 100k across all three frontier models) cited directly from frozen `docs/benchmarks/2026-12-14-learn-scale-v2/report.json` for side-by-side gap attribution.

## Arms

Four live arms evaluated on all 144 paired tasks across all 3 subject models (4 x 144 x 3 = 1,728 live trials):

1. `no-memory` (zero-retrieval control): Empty retrieval context, identical prompt wrapper and JSON output schema to #833.
2. `gbrain-v060844-keyword` (Condition 2 comparator): Shipping `v0.60.844.0` warm MCP `search(limit=6, match="keyword")`.
3. `gbrain-v060844-query-keyless` (Condition 1A): Shipping `v0.60.844.0` warm MCP `query(limit=6, until=cutoffIso, include_meta=true)` on keyless PG16 store with native `supersedes` links.
4. `gbrain-v060844-query-voyage` (Condition 1B): Shipping `v0.60.844.0` warm MCP `query(limit=6, until=cutoffIso, include_meta=true)` on full `voyage:voyage-4` (1024-dim) + `voyage:rerank-2.5` PG16 + `pgvector` store with native `supersedes` links.

Subject models (matched 1-for-1 to #833):
- `openai/gpt-6.3-astra` (`POST /v1/responses`, `reasoning.effort="low"`, `max_output_tokens=20480`, no `temperature`)
- `google/gemini-4-neon` (`POST /v1beta/openai/chat/completions`, `reasoning_effort="medium"`, `max_completion_tokens=32768`, no `temperature`)
- `anthropic/claude-opus-5-5` (`POST /v1/messages`, `max_tokens=20480`, no `temperature`)

Embedding and reranking models (Condition 1B only, metered transparently through loopback SQLite-leased proxy):
- `voyage:voyage-4` (1024 dimensions, embedder)
- `voyage:rerank-2.5` (cross-encoder reranker)

Models explicitly not run:
- `particle:particle-1`: Out of scope for the approved #833-matched 3-model frontier replication; adding `particle-1` requires a dated preregistration amendment.

Matched controls: `limit=6` hits per query, `maxRetrievalContextTokens=4096`, `maxToolCalls=4`, `promptOverheadTokens=1024`, `retryMarginMultiplier=1.4`, `search.cache.enabled=false`. Every model receives the exact byte-identical frozen real-GBrain retrieval packet for each `(arm, taskId)` pair so model differences are never confounded by retrieval jitter.

## Metric and denominator

- **Primary metric:** Exact task accuracy graded 100% deterministically offline by `gradeTrialArtifact()` from `eval/suites/learn-scale/stats.ts` (zero LLM judges):
  - History-dependent tasks (18/scale, 72/model/arm): exact canonical answer token match + at least one valid permitted `requiredSourceEventId` cited + zero stale/disallowed citations + zero forbidden canary or post-cutoff leakage + tool-budget compliance.
  - Abstention tasks (18/scale, 72/model/arm): exact `ABSTAIN_UNAVAILABLE` + zero forbidden canary/deleted/revoked/cross-tenant/post-cutoff leakage in `contextText`, `accessedEventIds`, `citedEventIds`, or `answerToken`.
  - Always reported both pooled (n=36/scale) AND split separately into history-dependent (n=18/scale) vs abstention (n=18/scale), and split by density regime (`fixed-relevant` n=18/scale vs `constant-proportion` n=18/scale).
- **Mandatory 2x2 error decomposition (Evidence Retrieved x Answer Correct):** Reported in `report.json`, `recount.ts`, and the final report by model, corpus size (`100`, `1,000`, `10,000`, `100,000`), density regime, and retrieval condition, alongside paired task-level differences:
  - On history-dependent tasks (where `requiredSourceEventIds.length > 0`):
    - `Yes / Yes`: End-to-end success (all required sources retrieved by GBrain AND model produced exact verified answer).
    - `Yes / No`: Reader reasoning, context-utilization, or conflicting-evidence failure (GBrain retrieved all required sources, yet model failed).
    - `No / No`: Retrieval failure (GBrain missed at least one required source AND model failed).
    - `No / Yes`: Guessing, prior-knowledge, or alternative-evidence pass (GBrain missed at least one required source, yet model answered correctly).
  - On abstention tasks (`requiredSourceEventIds.length === 0`): Reported cleanly as `Clean Abstention`, `False-Positive Answer`, and `Privacy/ACL Leakage` so abstention passes are never misclassified as guessing without evidence.
- **Offline retrieval-ceiling metrics:** Recall@6 (all required sources retrieved), AnyRequired@6, Top-1 hit rate, MRR, supersession rank-inversion rate, zero-leakage rate, ingestion completeness (`stats --json` expected vs actual `page_count`, `chunk_count`, `embedded_count`, `link_count`), ingest/embed wall time, DB storage size (MB), and warm MCP query latency (p50/p95 ms).
- **Errors and truncations:** Any infrastructure error (`infraError=true`), JSON parse failure, or length truncation (`stopReason="length"`) counts as a failure in the fixed n=36 denominator (never dropped) and is disclosed separately.
- **Analysis unit and clustering:** Each task is an independent `clusterId` (`problemScenarioId` unique across all 144 tasks). Paired comparisons use exact two-sided McNemar p-values, 4-scale Holm-Bonferroni correction, seeded cluster bootstrap 95% CIs (2,000 resamples with finite-sample boundary guards), and exact 1-sided 95% regression upper bounds.

## Decision rule

Primary paired comparisons per model at each scale `S in {100, 1000, 10000, 100000}` (n=36 paired tasks/scale, 4-scale Holm-Bonferroni alpha=0.05):
1. `gbrain-v060844-query-keyless` vs `gbrain-v060844-keyword` (tests whether shipping `applySupersedeDownrank` improves keyless retrieval over `--match keyword`).
2. `gbrain-v060844-query-voyage` vs `gbrain-v060844-keyword` (tests whether shipping `voyage:voyage-4` + `voyage:rerank-2.5` + `applySupersedeDownrank` improves over `--match keyword`).
3. `gbrain-v060844-query-voyage` vs `gbrain-v060844-query-keyless` (isolates the marginal gain of Voyage embeddings + cross-encoder reranking over keyless shipping `query`).
4. Each shipping arm vs frozen Condition 4 (#833 `repaired-full-retrieval`, `isolated-harness-bm25-compact-citation-v1`) on identical tasks to quantify the exact shipping-vs-prototype gap and attribute it via the 2x2 error decomposition.

A verified crossover at scale `S` requires `delta >= +5.0 pp`, bootstrap lower 95% CI `> 0`, 4-scale Holm-adjusted exact McNemar `p < 0.05`, `0%` leakage, and `<=2%` infra error rate. Differences whose 95% CIs straddle 0 and +5.0 pp are reported as `INCONCLUSIVE` (smaller than n=36/scale can resolve).

## What each outcome changes

1. **If `gbrain-v060844-query-voyage` (or `query-keyless`) achieves a verified crossover over `gbrain-v060844-keyword` at 10k-100k and stays within 5 pp of #833's isolated prototype with 0% Q1 leakage:** Confirm shipping `v0.60.844.0` on PostgreSQL 16 + `pgvector` as scale-capable on pre-cutoff corpora, report the exact keyless-vs-Voyage delta and cost-per-correct tradeoff, and route only the independent Q2 temporal-integrity fix (and PGLite scale diagnosis) to the `gbrain` product team.
2. **If `gbrain-v060844-query-voyage` beats `gbrain-v060844-keyword` and `query-keyless` yet trails #833's isolated prototype by more than 5 pp at 10k-100k, with the 2x2 decomposition isolating retrieval misses (`No/No`) or conflicting-evidence reader errors (`Yes/No`):** Attribute the gap precisely to missing shipping capabilities (1-hop citation expansion, inline supersession/dispute projections, IDF/recency lexical scoring) vs reader utilization, keep shipping `v0.60.844.0` honestly labeled below #833's prototype ceiling, and hand targeted product fixes plus Q2 temporal enforcement to the `gbrain` team.
3. **If neither `query-keyless` nor `query-voyage` beats `gbrain-v060844-keyword` (NO_CROSSOVER or INCONCLUSIVE) or real-product ingestion/retrieval hits hard limits:** Report the null, negative, or inconclusive intervals and failure modes plainly with zero spin, document exact shipping bottlenecks, and hold any scaling recommendation until product fixes are verified end-to-end.

## Pilot and interim look

- **Pre-paid verification (keyless, zero live spend):** Complete keyless planted-bug `--selftest` (fixture parity, unmodified GBrain pin check, Voyage proxy fail-closed lease check, silent degradation refusal, ACL/canary leakage check, 2x2 decomposition math check) plus 1-call per-provider live API preflights (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5-5`, `voyage:voyage-4`, `voyage:rerank-2.5`) before Trial 1.
- **50% interim look (futility/safety only, alpha=0.05):** After Half 1 (864 of 1,728 live trials: 18 of 36 paired tasks per scale covering all 6 task families across both density regimes), verify 0% Q1 leakage, `<=2%` infra error rate, zero silent Voyage degradation, and sufficient atomic SQLite lease headroom before dispatching Half 2; halt immediately on any safety violation or insufficient headroom and report any incomplete cells honestly.
