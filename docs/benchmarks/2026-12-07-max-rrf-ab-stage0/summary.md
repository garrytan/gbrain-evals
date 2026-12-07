# Per-Sub-Query MAX-RRF + Reranker 4-Arm Paired A/B Gate — Uncounted Stage-0 Smoke Calibration (ossgb-1206 #4)

> **Uncounted Stage-0 smoke / pilot calibration (R112 / R139).** This run verifies fail-closed reranker integrity, `knobsHash` cache isolation, frozen query-expansion replay parity, A/A noise floor, treatment activation, and per-corpus baseline headroom ahead of full confirmation (121 `multi-session` + 127 `temporal-reasoning` + 24 Bitter Lesson worlds). It is not a published headline product claim (`publishable: false`).

## Takeaways

- **We verified all fail-closed integrity gates cleanly on pinned gbrain `0.60.814.0`.** Keyless R152 `selftest` caught **4/4** planted faults (silent reranker error, empty 200 passthrough, `legacy_sum`/`max_rrf` cache-key collision, and expansion drift), live reranker-ON arms completed **264** scored reranks with **0** silent fallbacks, and the R152 A/A replicate measured **+0.0 pp** `recall_all@5` delta (75.8% exact top-10 order match). Gate verdict: **`GO_WITH_HEADROOM_NOTE`** — bitter-lesson (52.9% recall_all@5) has strong headroom (<75%), whereas longmemeval-s (96.9% recall_all@5) sits near ceiling; weight Phase 2 recall-lift power on headroom corpora and treat near-ceiling slices as non-inferiority / reranker-ablation checks.
- **Early uncounted diagnostic signal (66 scored questions across longmemeval-s + bitter-lesson):** Arm 2 (`max_rrf + rerank-3-lite`) vs Arm 1 (controlled no-expansion baseline) moved `recall_all@5` by **+1.5 pp** (McNemar 1W/0L, p=1.0000) and `nDCG@10` by **+0.008**; Arm 2 vs Arm 4 (`legacy_sum + rerank-3-lite`) moved `recall_all@5` by **+1.5 pp** (1W/0L, p=1.0000).
- **Cross-encoder reranker ablation (Arm 3 reranker OFF vs Arm 2 reranker ON):** Turning `voyage:rerank-3-lite` off on `max_rrf` moved `recall_all@5` by **-9.1 pp** (McNemar 0W/6L, raw p=0.0313, Holm p=0.0938), `nDCG@10` by **-0.096**, and `MRR` by **-0.106** — full Phase 2 confirmation will decide default settings on the complete corpus.

## Configuration & Provenance

- **Mode:** `stage0-smoke` (`uncounted_stage0_smoke: true`, `publishable: false`)
- **gbrain build pinned:** `0.60.814.0` (`github:garrytan/gbrain#f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088`)
- **Controlled retrieval pool (all 4 arms):** `limit=30`, `reranker.top_n_in=30`, `reranker.timeout_ms=15000`, `tokenBudget=0` (Arm 1 isolates expansion/fusion/rerank against this shared controlled pool rather than default balanced `limit=25, top_n_in=25, timeout_ms=5000, tokenBudget=12000`)
- **Embedder / Reranker / Frozen Expansion Generator:** `voyage:voyage-4@1024` / `voyage:rerank-3-lite` / `gemini:gemini-4-neon` (zero LLM readers, zero LLM judges, zero Particle calls)
- **Frozen Expansions SHA-256:** `b8e9217fc845198809ee217f0a63ab44dcbd96e544865795b1e81fe7ebbfe033` (mean 2.00 variants/question replayed identically across Arms 2-4)
- **Report SHA-256:** `e6a81b54dccdd67a279fe098591a0532a36e891d1a1ccc6371ed712d10dcfae2`
- **Scored questions:** 66 (longmemeval-s=32, bitter-lesson=34; 20 abstentions excluded from recall denominators; 64/66 feasible for `recall_all@5` with `|gold|<=5`)
- **Attribution correction (2026-12-07):** Arm 3 is a cross-encoder reranker ablation (`reranker OFF vs ON`) testing whether dropping `voyage:rerank-3-lite` holds up on `gbrain`'s corpora. An earlier version of this summary and the frozen run JSON files (`receipt-public.json`, `report.json`, `stage0-handoff.json`) misattributed an anti-reranker default to EverOS; EverOS's own retrieval docs (`https://docs.evermind.ai/open-source/retrieval`) recommend `hybrid` (BM25 + vectors + hierarchical fusion + LLM rerank) as their default. Those immutable JSON artifacts stay byte-identical so their SHA-256 provenance stays intact, and no measured score changed.

## Stage-0 Gate Scorecard (R139 / R152)

| Gate | Requirement | Measured | Status |
|---|---|---|---|
| R152 keyless `selftest` | 4/4 planted integrity faults caught fail-closed | 4/4 caught | PASS |
| Fail-closed reranker integrity | 0 silent reranker fallbacks in Arms 1, 2, 4, A/A (100% head scored) | 0 fallbacks (264 calls verified) | PASS |
| `knobsHash` / cache isolation | 4 pairwise-distinct hashes (`max_rrf` != `legacy_sum`) | 4/4 unique; isolated engine/arm | PASS |
| Frozen expansion parity | Identical replayed variants across Arms 2-4; 0 in Arm 1 | 66/66 verified | PASS |
| R152 A/A determinism / noise floor | Arm 1 vs Arm 1 replicate delta measured | recall@5 +0.0 pp, nDCG@10 0.000, top-10 exact 75.8% | MEASURED |
| R139 treatment activation | arm2 vs arm1 and arm2 vs arm4 top-10 divergence >= 50.0% and > A/A jitter (24.2%) | arm2 vs arm1 87.9%, arm2 vs arm4 90.9%, binary@5 9.1% | PASS |
| R139 baseline ceiling (Arm 1) | Per-corpus and pooled < 75.0% headroom check | pooled 74.2% (feasible 76.6%); longmemeval-s=96.9% (near ceiling), bitter-lesson=52.9% (<75%) | HEADROOM NOTE |

## Overall 4-Arm Retrieval Summary (Uncounted Stage-0 Smoke)

> *Latency note:* `p50 ms (diag)` reflects fixed sequential arm execution over a shared SQLite query-embedding cache (Arms 1-2 pay cold query embeddings while Arms 3-4 and A/A mostly hit cache) and excludes frozen expansion LLM time; it is diagnostic only, not a controlled arm latency benchmark.

| Arm | Expansion | Fusion | Reranker | recall_all@5 (feasible) | recall_all@10 | nDCG@10 | MRR@10 | p50 ms (diag) |
|---|---|---|---|---:|---:|---:|---:|---:|
| `arm1_shipped_baseline` | off | `legacy_sum` | ON | 74.2% (76.6%) | 75.8% | 0.810 | 0.825 | 462 |
| `arm2_max_rrf_rerank` | frozen | `max_rrf` | ON | 75.8% (78.1%) | 78.8% | 0.818 | 0.827 | 570 |
| `arm3_max_rrf_no_rerank` | frozen | `max_rrf` | OFF | 66.7% (68.8%) | 71.2% | 0.722 | 0.720 | 362 |
| `arm4_legacy_sum_rerank` | frozen | `legacy_sum` | ON | 74.2% (76.6%) | 78.8% | 0.817 | 0.835 | 485 |
| `arm1_aa_replicate` | off | `legacy_sum` | ON | 74.2% (76.6%) | 75.8% | 0.810 | 0.825 | 366 |

## Per-Corpus & Per-Stratum Breakdown (Arm 1 / Arm 2 / Arm 3 / Arm 4 recall_all@5 & nDCG@10)

| Slice | n | Arm 1 r@5 (nDCG) | Arm 2 r@5 (nDCG) | Arm 3 r@5 (nDCG) | Arm 4 r@5 (nDCG) |
|---|---:|---:|---:|---:|---:|
| **corpus:longmemeval-s** | 32 | 96.9% (0.962) | 96.9% (0.966) | 90.6% (0.928) | 96.9% (0.977) |
| **corpus:bitter-lesson** | 34 | 52.9% (0.667) | 55.9% (0.679) | 44.1% (0.528) | 52.9% (0.666) |
| stratum:blm:S1 | 6 | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) |
| stratum:blm:S2 | 8 | 100.0% (1.000) | 100.0% (1.000) | 87.5% (0.813) | 100.0% (1.000) |
| stratum:blm:S3 | 4 | 0.0% (0.168) | 0.0% (0.168) | 0.0% (0.039) | 0.0% (0.133) |
| stratum:blm:S4 | 4 | 50.0% (0.375) | 50.0% (0.375) | 0.0% (0.000) | 50.0% (0.358) |
| stratum:blm:S6 | 4 | 0.0% (0.334) | 25.0% (0.399) | 0.0% (0.488) | 0.0% (0.264) |
| stratum:blm:S7 | 2 | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) |
| stratum:blm:S8 | 6 | 0.0% (0.529) | 0.0% (0.555) | 0.0% (0.222) | 0.0% (0.601) |
| stratum:multi-session | 16 | 100.0% (0.995) | 100.0% (1.000) | 87.5% (0.944) | 100.0% (0.995) |
| stratum:temporal-reasoning | 16 | 93.8% (0.929) | 93.8% (0.931) | 93.8% (0.912) | 93.8% (0.959) |

## Paired Contrasts (Exact McNemar Strictly on Binary recall_all@K; Paired Bootstrap CI on nDCG@10 & MRR)

| Contrast | recall_all@5 Δ (95% CI) | McNemar @5 (B>A / A>B, p / Holm) | recall_all@10 Δ | McNemar @10 (B>A / A>B, p) | nDCG@10 Δ (95% CI, p_flip) | MRR Δ (p_flip) |
|---|---:|---|---:|---|---:|---:|
| `arm2_vs_arm1` | +1.5 pp [+0.0 pp, +2.3 pp] | 1W/0L, p=1.0000 / 1.0000 | +3.0 pp | 2W/0L, p=0.5000 | +0.008 [-0.001, +0.012] (p=0.2474) | +0.002 (p=1.0000) |
| `arm2_vs_arm4` | +1.5 pp [+0.0 pp, +2.3 pp] | 1W/0L, p=1.0000 / 1.0000 | +0.0 pp | 1W/1L, p=1.0000 | +0.002 [-0.030, +0.011] (p=0.8308) | -0.008 (p=0.4954) |
| `arm3_vs_arm2` | -9.1 pp [-14.1 pp, +0.0 pp] | 0W/6L, p=0.0313 / 0.0938 | -7.6 pp | 0W/5L, p=0.0625 | -0.096 [-0.130, -0.012] (p=0.0227) | -0.106 (p=0.2537) |
| `arm3_vs_arm1` | -7.6 pp [-12.1 pp, +0.0 pp] | 0W/5L, p=0.0625 | -4.5 pp | 1W/4L, p=0.3750 | -0.088 [-0.119, -0.010] (p=0.0320) | -0.104 (p=0.2429) |
| `arm4_vs_arm1` | +0.0 pp [+0.0 pp, +0.0 pp] | 0W/0L, p=1.0000 | +3.0 pp | 2W/0L, p=0.5000 | +0.006 [-0.001, +0.036] (p=0.4949) | +0.010 (p=0.4876) |
| `aa_arm1_vs_arm1_replicate` | +0.0 pp [+0.0 pp, +0.0 pp] | 0W/0L, p=1.0000 | +0.0 pp | 0W/0L, p=1.0000 | -0.000 [-0.000, +0.000] (p=1.0000) | +0.000 (p=1.0000) |

## Disclosures

gbrain is Garry Tan's own project.
