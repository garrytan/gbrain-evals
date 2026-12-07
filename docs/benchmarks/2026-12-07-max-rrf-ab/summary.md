# Per-Sub-Query MAX-RRF + Reranker 4-Arm Paired A/B Gate — Full Paired Confirmation Run (ossgb-1206 #4)

> **Full paired confirmation run.** Deterministic retrieval evaluation across all four paired arms using frozen query expansions.

## Takeaways

- **E1 (`search.subquery_fusion=max_rrf`): `KEEP_OPT_IN_OFF`.** Keep search.subquery_fusion=max_rrf opt-in OFF: the shipped max_rrf configuration (which runs extra per-sub-query lexical arms and subquery-coverage rerank pooling when expansion is active) did not clear 4-endpoint Holm significance on the designated primary Bitter Lesson recall-lift gate (Bitter Lesson (df=23) Arm 2 vs Arm 4: recall_all@5 +0.6 pp (4-endpoint Holm p=0.6625), nDCG@10 +0.003 (4-endpoint Holm p=0.6952), MRR +0.005 (4-endpoint Holm p=0.6625); no statistically significant LongMemEval-S regression detected (LongMemEval-S Arm 2 vs Arm 4: recall_all@5 +1.6 pp (raw p=0.2188, 4-endpoint Holm p=0.6563), nDCG@10 +0.006 (raw p=0.0371, 4-endpoint Holm p=0.1484); isolated secondary-corpus nominal p<0.05 does not clear an 8-endpoint correction across both corpora)). Keep search.expansion opt-in OFF as well: enabling LLM expansion over the no-expansion baseline did not lift Bitter Lesson recall (Bitter Lesson Arm 2 vs Arm 1: recall_all@5 -0.1 pp (4-endpoint Holm p=1.0000), nDCG@10 -0.002 (4-endpoint Holm p=1.0000)).
- **F1 (Cross-encoder reranker ablation — `voyage:rerank-3-lite`): `CONFIRM_KEEP_DEFAULT_ON`.** Confirm keep voyage:rerank-3-lite default ON (cross-encoder reranker ablation: reranker OFF vs ON): turning the reranker off causes a statistically significant Holm-adjusted accuracy drop (Bitter Lesson (df=23) Arm 3 (OFF) vs Arm 2 (ON): recall_all@5 -6.1 pp (4-endpoint Holm p=0.0000), nDCG@10 -0.115 (4-endpoint Holm p=0.0000), MRR -0.143 (4-endpoint Holm p=0.0000); LongMemEval-S Arm 3 (OFF) vs Arm 2 (ON): recall_all@5 -10.1 pp (4-endpoint Holm p=0.0000), nDCG@10 -0.068 (4-endpoint Holm p=0.0003), MRR -0.065 (4-endpoint Holm p=0.0003)).
- **We verified all fail-closed integrity gates cleanly on pinned gbrain `0.60.814.0`.** Keyless R152 `selftest` caught **4/4** planted faults, live reranker-ON arms completed **4256** scored reranks with **0** silent fallbacks, all **4/4** arm `knobsHash` digests isolated cleanly, **1064/1064** frozen expansions replayed identically, and R152 A/A measured **+0.1 pp** `recall_all@5` delta (70.9% exact top-10 match).

## Configuration & Provenance

- **Mode:** `full` (`uncounted_stage0_smoke: false`, `publishable: true`)
- **gbrain build pinned:** `0.60.814.0` (`github:garrytan/gbrain#f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088`)
- **Controlled retrieval pool (all 4 arms):** `limit=30`, `reranker.top_n_in=30`, `reranker.timeout_ms=15000`, `tokenBudget=0` (Arm 1 isolates expansion/fusion/rerank against this shared controlled pool rather than default balanced `limit=25, top_n_in=25, timeout_ms=5000, tokenBudget=12000`)
- **Embedder / Reranker / Frozen Expansion Generator:** `voyage:voyage-4@1024` / `voyage:rerank-3-lite` / `gemini:gemini-4-neon` (zero LLM readers, zero LLM judges, zero Particle calls)
- **Frozen Expansions SHA-256:** `acfdfb08298df2e200581e3eb9c30438f24846d84a90d90882039e6d482d3ea0` (mean 2.00 variants/question replayed identically across Arms 2-4)
- **Report SHA-256:** `4b7e5ff2e9af6775f8e71dc8bd1cafbcd7ca1f49da349a880af84111e90d5b0d`
- **Scored questions:** 1064 (longmemeval-s=248, bitter-lesson=816; 66 abstentions excluded from recall denominators; 1013/1064 feasible for `recall_all@5` with `|gold|<=5`)
- **Attribution correction (2026-12-07):** Arm 3 is a cross-encoder reranker ablation (`reranker OFF vs ON`) testing whether dropping `voyage:rerank-3-lite` holds up on `gbrain`'s corpora. An earlier version of this summary and the frozen run JSON files (`report.json`, `receipt-public.json`, `counted-handoff.json`) misattributed an anti-reranker default to EverOS; EverOS's own retrieval docs (`https://docs.evermind.ai/open-source/retrieval`) recommend `hybrid` (BM25 + vectors + hierarchical fusion + LLM rerank) as their default. Those immutable JSON artifacts stay byte-identical so their SHA-256 provenance and raw-row archive hashes remain intact, and no counted score, contrast, or recommendation changed.

## Stage-0 Gate Scorecard (R139 / R152)

| Gate | Requirement | Measured | Status |
|---|---|---|---|
| R152 keyless `selftest` | 4/4 planted integrity faults caught fail-closed | 4/4 caught | PASS |
| Fail-closed reranker integrity | 0 silent reranker fallbacks in Arms 1, 2, 4, A/A (100% head scored) | 0 fallbacks (4256 calls verified) | PASS |
| `knobsHash` / cache isolation | 4 pairwise-distinct hashes (`max_rrf` != `legacy_sum`) | 4/4 unique; isolated engine/arm | PASS |
| Frozen expansion parity | Identical replayed variants across Arms 2-4; 0 in Arm 1 | 1064/1064 verified | PASS |
| R152 A/A determinism / noise floor | Arm 1 vs Arm 1 replicate delta measured | recall@5 +0.1 pp, nDCG@10 0.000, top-10 exact 70.9% | MEASURED |
| R139 treatment activation | arm2 vs arm1 and arm2 vs arm4 top-10 divergence >= 50.0% and > A/A jitter (29.1%) | arm2 vs arm1 86.2%, arm2 vs arm4 89.8%, binary@5 9.9% | PASS |
| R139 baseline ceiling (Arm 1) | Per-corpus and pooled < 75.0% headroom check | pooled 62.8% (feasible 65.9%); longmemeval-s=94.4% (near ceiling), bitter-lesson=53.2% (<75%) | HEADROOM NOTE |

## Overall 4-Arm Retrieval Summary

> *Latency note:* `p50 ms (diag)` reflects fixed sequential arm execution over a shared SQLite query-embedding cache (Arms 1-2 pay cold query embeddings while Arms 3-4 and A/A mostly hit cache) and excludes frozen expansion LLM time; it is diagnostic only, not a controlled arm latency benchmark.

| Arm | Expansion | Fusion | Reranker | recall_all@5 (feasible) | recall_all@10 | nDCG@10 | MRR@10 | p50 ms (diag) |
|---|---|---|---|---:|---:|---:|---:|---:|
| `arm1_shipped_baseline` | off | `legacy_sum` | ON | 62.8% (65.9%) | 67.0% | 0.725 | 0.752 | 539 |
| `arm2_max_rrf_rerank` | frozen | `max_rrf` | ON | 62.9% (66.0%) | 67.2% | 0.725 | 0.753 | 718 |
| `arm3_max_rrf_no_rerank` | frozen | `max_rrf` | OFF | 55.8% (58.6%) | 59.4% | 0.621 | 0.629 | 540 |
| `arm4_legacy_sum_rerank` | frozen | `legacy_sum` | ON | 62.0% (65.2%) | 67.0% | 0.721 | 0.750 | 595 |
| `arm1_aa_replicate` | off | `legacy_sum` | ON | 62.7% (65.8%) | 67.0% | 0.725 | 0.752 | 460 |

## Per-Corpus & Per-Stratum Breakdown (Arm 1 / Arm 2 / Arm 3 / Arm 4 recall_all@5 & nDCG@10)

| Slice | n | Arm 1 r@5 (nDCG) | Arm 2 r@5 (nDCG) | Arm 3 r@5 (nDCG) | Arm 4 r@5 (nDCG) |
|---|---:|---:|---:|---:|---:|
| **corpus:longmemeval-s** | 248 | 94.4% (0.958) | 95.2% (0.965) | 85.1% (0.897) | 93.5% (0.959) |
| **corpus:bitter-lesson** | 816 | 53.2% (0.654) | 53.1% (0.652) | 46.9% (0.537) | 52.5% (0.649) |
| stratum:blm:S1 | 144 | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) |
| stratum:blm:S2 | 192 | 99.5% (0.995) | 99.0% (0.990) | 89.6% (0.778) | 100.0% (1.000) |
| stratum:blm:S3 | 96 | 0.0% (0.130) | 0.0% (0.134) | 0.0% (0.070) | 0.0% (0.141) |
| stratum:blm:S4 | 96 | 26.0% (0.181) | 26.0% (0.181) | 5.2% (0.042) | 19.8% (0.147) |
| stratum:blm:S6 | 96 | 22.9% (0.519) | 21.9% (0.497) | 12.5% (0.479) | 20.8% (0.509) |
| stratum:blm:S7 | 48 | 100.0% (1.000) | 100.0% (1.000) | 100.0% (1.000) | 97.9% (0.979) |
| stratum:blm:S8 | 144 | 2.8% (0.493) | 3.5% (0.502) | 1.4% (0.280) | 4.2% (0.488) |
| stratum:multi-session | 121 | 96.7% (0.969) | 97.5% (0.975) | 88.4% (0.923) | 95.0% (0.972) |
| stratum:temporal-reasoning | 127 | 92.1% (0.948) | 92.9% (0.954) | 81.9% (0.872) | 92.1% (0.946) |

## Bitter Lesson Paired Contrasts (Primary Recall-Lift Gate — World-Clustered Sign-Flip, df=23)

> Inference unit: whole Bitter Lesson worlds (`n_clusters` worlds). Binary and continuous p-values use world-clustered sign-flip permutation with Holm correction across the 3 primary contrasts (`arm2_vs_arm1`, `arm2_vs_arm4`, `arm3_vs_arm2`); question-level McNemar is NOT used on clustered worlds (`W/L` counts are descriptive only).

| Contrast | recall_all@5 Δ (95% CI) | World sign-flip @5 (df=23, p / Holm; W/L desc) | recall_all@10 Δ (95% CI) | World sign-flip @10 (df=23, p / Holm; W/L desc) | nDCG@10 Δ (95% CI, p / Holm) | MRR Δ (95% CI, p / Holm) |
|---|---:|---|---:|---|---:|---:|
| `arm2_vs_arm1` | -0.1 pp [-0.9 pp, +0.6 pp] | p=1.0000 / 1.0000 (4W/5L) | +0.0 pp [-1.2 pp, +1.2 pp] | p=1.0000 / 1.0000 (9W/9L) | -0.002 [-0.009, +0.005] (p=0.6579 / 0.6952) | +0.000 [-0.008, +0.009] (p=0.9122 / 0.9122) |
| `arm2_vs_arm4` | +0.6 pp [+0.0 pp, +1.3 pp] | p=0.1797 / 0.3594 (9W/4L) | +0.0 pp [-1.3 pp, +1.3 pp] | p=1.0000 / 1.0000 (14W/14L) | +0.003 [-0.003, +0.009] (p=0.3476 / 0.6952) | +0.005 [-0.001, +0.012] (p=0.1656 / 0.3312) |
| `arm3_vs_arm2` | -6.1 pp [-7.7 pp, -4.5 pp] | p=0.0000 / 0.0000 (7W/57L) | -8.7 pp [-10.4 pp, -7.0 pp] | p=0.0000 / 0.0000 (3W/74L) | -0.115 [-0.130, -0.101] (p=0.0000 / 0.0000) | -0.143 [-0.162, -0.123] (p=0.0000 / 0.0000) |
| `arm3_vs_arm1` | -6.3 pp [-7.5 pp, -5.0 pp] | p=0.0000 (7W/58L) | -8.7 pp [-10.0 pp, -7.4 pp] | p=0.0000 (4W/75L) | -0.117 [-0.129, -0.105] (p=0.0000) | -0.142 [-0.159, -0.125] (p=0.0000) |
| `arm4_vs_arm1` | -0.7 pp [-1.5 pp, -0.1 pp] | p=0.1094 (3W/9L) | +0.0 pp [-1.2 pp, +1.2 pp] | p=1.0000 (13W/13L) | -0.005 [-0.011, +0.002] (p=0.1710) | -0.005 [-0.013, +0.004] (p=0.3110) |
| `aa_arm1_vs_arm1_replicate` | +0.0 pp [+0.0 pp, +0.0 pp] | p=1.0000 (0W/0L) | +0.0 pp [+0.0 pp, +0.0 pp] | p=1.0000 (0W/0L) | -0.000 [-0.000, +0.000] (p=0.6276) | +0.000 [-0.001, +0.000] (p=0.9844) |

## Bitter Lesson Stratified Paired Contrasts (S1-S8, World-Clustered Sign-Flip)

| Stratum | n (worlds) | Arm 2 vs Arm 1 r@5 Δ (p_flip) | Arm 2 vs Arm 4 r@5 Δ (p_flip) | Arm 3 vs Arm 2 r@5 Δ (p_flip) | Arm 2 vs Arm 4 nDCG@10 Δ (p_flip) | Arm 3 vs Arm 2 nDCG@10 Δ (p_flip) |
|---|---:|---:|---:|---:|---:|---:|
| `blm:S1` | 144 (24) | +0.0 pp (p=1.0000) | +0.0 pp (p=1.0000) | +0.0 pp (p=1.0000) | +0.000 (p=1.0000) | +0.000 (p=1.0000) |
| `blm:S2` | 192 (24) | -0.5 pp (p=1.0000) | -1.0 pp (p=0.5000) | -9.4 pp (p=0.0001) | -0.010 (p=0.5000) | -0.212 (p=0.0000) |
| `blm:S3` | 96 (24) | +0.0 pp (p=1.0000) | +0.0 pp (p=1.0000) | +0.0 pp (p=1.0000) | -0.007 (p=0.3526) | -0.064 (p=0.0000) |
| `blm:S4` | 96 (24) | +0.0 pp (p=1.0000) | +6.3 pp (p=0.0313) | -20.8 pp (p=0.0000) | +0.033 (p=0.0020) | -0.139 (p=0.0000) |
| `blm:S6` | 96 (24) | -1.0 pp (p=1.0000) | +1.0 pp (p=1.0000) | -9.4 pp (p=0.0078) | -0.012 (p=0.2886) | -0.018 (p=0.5980) |
| `blm:S7` | 48 (24) | +0.0 pp (p=1.0000) | +2.1 pp (p=1.0000) | +0.0 pp (p=1.0000) | +0.021 (p=1.0000) | +0.000 (p=1.0000) |
| `blm:S8` | 144 (24) | +0.7 pp (p=1.0000) | -0.7 pp (p=1.0000) | -2.1 pp (p=0.4531) | +0.014 (p=0.2543) | -0.222 (p=0.0000) |

## LongMemEval-S Paired Contrasts (Unclustered Non-Inferiority & Reranker Ablation)

> Inference unit: independent LongMemEval-S questions (`n_clusters == n_pairs`). Exact paired McNemar with Holm correction across the 3 primary contrasts governs binary `recall_all@5` and `recall_all@10`; paired bootstrap 95% CIs and Holm-adjusted sign-flip p-values govern `nDCG@10` and `MRR`.

| Contrast | recall_all@5 Δ (95% CI) | McNemar @5 (B>A / A>B, p / Holm) | recall_all@10 Δ (95% CI) | McNemar @10 (B>A / A>B, p / Holm) | nDCG@10 Δ (95% CI, p / Holm) | MRR Δ (95% CI, p / Holm) |
|---|---:|---|---:|---|---:|---:|
| `arm2_vs_arm1` | +0.8 pp [-0.8 pp, +2.4 pp] | 3W/1L, p=0.6250 / 0.6250 | +0.8 pp [+0.0 pp, +2.0 pp] | 2W/0L, p=0.5000 / 1.0000 | +0.007 [+0.002, +0.012] (p=0.0041 / 0.0082) | +0.004 [-0.004, +0.012] (p=0.6250 / 1.0000) |
| `arm2_vs_arm4` | +1.6 pp [+0.0 pp, +3.6 pp] | 5W/1L, p=0.2188 / 0.4375 | +0.8 pp [+0.0 pp, +2.0 pp] | 2W/0L, p=0.5000 / 1.0000 | +0.006 [+0.000, +0.011] (p=0.0371 / 0.0371) | -0.001 [-0.008, +0.006] (p=1.0000 / 1.0000) |
| `arm3_vs_arm2` | -10.1 pp [-14.5 pp, -6.0 pp] | 3W/28L, p=0.0000 / 0.0000 | -4.8 pp [-7.7 pp, -2.4 pp] | 0W/12L, p=0.0005 / 0.0015 | -0.068 [-0.091, -0.046] (p=0.0001 / 0.0003) | -0.065 [-0.094, -0.037] (p=0.0001 / 0.0003) |
| `arm3_vs_arm1` | -9.3 pp [-13.7 pp, -5.2 pp] | 4W/27L, p=0.0000 | -4.0 pp [-7.3 pp, -1.2 pp] | 2W/12L, p=0.0129 | -0.061 [-0.085, -0.039] (p=0.0001) | -0.061 [-0.090, -0.033] (p=0.0002) |
| `arm4_vs_arm1` | -0.8 pp [-2.8 pp, +1.2 pp] | 2W/4L, p=0.6875 | +0.0 pp [+0.0 pp, +0.0 pp] | 0W/0L, p=1.0000 | +0.001 [-0.004, +0.006] (p=0.7065) | +0.005 [-0.001, +0.013] (p=0.2500) |
| `aa_arm1_vs_arm1_replicate` | -0.4 pp [-1.2 pp, +0.0 pp] | 0W/1L, p=1.0000 | +0.0 pp [+0.0 pp, +0.0 pp] | 0W/0L, p=1.0000 | -0.001 [-0.002, +0.000] (p=0.2500) | -0.001 [-0.002, +0.000] (p=1.0000) |

## Pooled Overall Paired Contrasts (Cluster-Aware Sign-Flip Inference)

> Pooled contrasts span clustered units (`n_clusters < n_pairs`) and lead with cluster sign-flip p-values and cluster-bootstrap 95% CIs; question-level McNemar is reserved strictly for unclustered LongMemEval-S above.

| Contrast | recall_all@5 Δ (95% CI) | World sign-flip @5 (df=271, p / Holm; W/L desc) | recall_all@10 Δ (95% CI) | World sign-flip @10 (df=271, p / Holm; W/L desc) | nDCG@10 Δ (95% CI, p / Holm) | MRR Δ (95% CI, p / Holm) |
|---|---:|---|---:|---|---:|---:|
| `arm2_vs_arm1` | +0.1 pp [-0.6 pp, +0.8 pp] | p=1.0000 / 1.0000 (7W/6L) | +0.2 pp [-0.8 pp, +1.2 pp] | p=0.8563 / 1.0000 (11W/9L) | +0.000 [-0.005, +0.006] (p=0.9117 / 0.9117) | +0.001 [-0.006, +0.008] (p=0.7155 / 0.7155) |
| `arm2_vs_arm4` | +0.8 pp [+0.2 pp, +1.6 pp] | p=0.0352 / 0.0703 (14W/5L) | +0.2 pp [-0.9 pp, +1.3 pp] | p=0.8622 / 1.0000 (16W/14L) | +0.004 [-0.001, +0.009] (p=0.1467 / 0.2934) | +0.004 [-0.002, +0.009] (p=0.2198 / 0.4396) |
| `arm3_vs_arm2` | -7.0 pp [-8.7 pp, -5.5 pp] | p=0.0001 / 0.0003 (10W/85L) | -7.8 pp [-9.2 pp, -6.3 pp] | p=0.0001 / 0.0003 (3W/86L) | -0.104 [-0.117, -0.091] (p=0.0001 / 0.0003) | -0.125 [-0.141, -0.106] (p=0.0001 / 0.0003) |
| `arm3_vs_arm1` | -7.0 pp [-8.5 pp, -5.5 pp] | p=0.0001 (11W/85L) | -7.6 pp [-8.9 pp, -6.3 pp] | p=0.0001 (6W/87L) | -0.104 [-0.115, -0.091] (p=0.0001) | -0.123 [-0.138, -0.105] (p=0.0001) |
| `arm4_vs_arm1` | -0.8 pp [-1.5 pp, -0.1 pp] | p=0.0762 (5W/13L) | +0.0 pp [-0.9 pp, +0.9 pp] | p=1.0000 (13W/13L) | -0.003 [-0.008, +0.002] (p=0.2182) | -0.002 [-0.009, +0.005] (p=0.5264) |
| `aa_arm1_vs_arm1_replicate` | -0.1 pp [-0.3 pp, +0.0 pp] | p=1.0000 (0W/1L) | +0.0 pp [+0.0 pp, +0.0 pp] | p=1.0000 (0W/0L) | -0.000 [-0.001, +0.000] (p=0.2321) | -0.000 [-0.001, +0.000] (p=0.5801) |

## Disclosures

gbrain is Garry Tan's own project.
