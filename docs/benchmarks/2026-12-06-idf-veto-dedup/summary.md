# Near-Duplicate IDF-Veto Rare-Word and Paraphrase Accuracy Benchmark (sb2-02)

## Takeaways

- **We learned that Step 1 (Arm 3: narrow technical discriminators + subject-aware mid-sentence proper nouns) lifts unconditional distinct-pair preservation from 5.0% to 78.3% overall (100.0% on Step-1-targeted strata) while holding true-paraphrase false vetoes at 2.7% (target <= 5.0%, checked on point estimates; Wilson 95% CIs are listed in every table below).** Arm 3 paraphrase false-veto breakdown: 1/110 inherited from pinned gbrain baseline `claimsDiverge`; 2/110 added by Step 1 sub-rules (`day-to-day`, `up-to-date`, with 0/110 across all other Step 1 sub-rules). You should exempt plain-English multi-hyphen idioms before enabling Step 1 default-on across every embedder threshold (voyage-4@1024 already clears <= 5.0% colliding false vetoes at every live threshold).
- **We learned that Arm 4 (saturating corpus-DF over 600 background facts) recovers Step-2-gap strata (97.5% overall at `maxDf=2`), with an unconditional paraphrase false-veto rate of 43.6%.** Recommendation for Step 2: **`narrow_step2_before_build`**: Step 1 (Arm 3) holds unconditional paraphrase false-veto at 2.7% and Step-1-targeted preservation at 100.0% (78.3% overall including Step-2-gap strata); colliding paraphrase false-veto > 5.0% at text-embedding-3-large@1536@0.92(3/56=5.4%), text-embedding-3-large@1536@0.95(2/32=6.3%). Arm 4 recovers >= 5.0 pp of all distinct pairs on Step-2-gap misses, but breaches the <= 5.0% paraphrase false-veto ceiling for maxDf in {1,2,3,5}; do not ship unconstrained corpus-DF without narrowing.
- **Synthetic in-sample scope & corpus-DF caveat:** these 250 pairs are synthetic and were authored alongside the Step 1 predicate spec (`sb2-02` §4.1), so Step-1-targeted preservation is an in-sample upper bound rather than held-out production recall. The 600-fact synthetic background corpus includes repeated phrasing templates to stress-test document-frequency decay; Arm 4 false-veto rates depend on corpus term frequencies (removing repeated background templates increases Arm 4 false vetoes further).
- **Honest deterministic ceiling:** common-word opposites (`approved`/`rejected`, `email`/`phone`, `buyer`/`seller`, etc., n=20) remain untouched at 0.0% unconditionally under Step 1 (and 0.0% under Arm 4 `maxDf=2`), confirming that common-word semantic opposites still belong to optional background LLM conflict review.

## Experiment Metadata

- **Mode:** `paid` (publishable: `true`)
- **Pinned gbrain:** `0.60.809.0` (`github:garrytan/gbrain#2006bf8fa90e10c44f173e8a0519f7d5f7966708`)
- **Dataset:** 120 distinct pairs (8 strata) + 110 true paraphrases (5 strata) + 20 common-word negative controls + 600 background facts (`dataset_sha256=32f8f2ee9b30ebfa5ff5c39442903ff319ea541757d9817c3eb0199552736ea5`)
- **Live gbrain thresholds measured (`claimsDiverge` call sites):** same-page shadow `0.85`, capture near-duplicate `0.92`, untyped consolidation `0.95` (`EXPLICIT_DUPLICATE_THRESHOLD` in `consolidate.ts`; explicit supersession in `capture-dedup.ts` uses per-model `SUPERSESSION_CALIBRATIONS` and does not invoke `claimsDiverge`).
- **Run ID:** `idf-veto-dedup-2026-12-07T01-22-28-428Z-0306180c`
- **Committed report SHA-256:** `bf90b4a5d51d9e0f95b722cc62854d5d6a46b16e1817c4b6113f2661d883e241`
- **Public receipt SHA-256:** `1fef4162f36e9a2632cbd11ea732295b0824cc49a0a2e688686adc47f97a6f66`
- **Private raw receipt SHA-256:** `24b73983724ee8054dafe7093aa9be0dc2fcad0df94431755cdf2bd437d002d9`

## Unconditional Predicate Comparison (Threshold-Free Upper Bound)

| Arm | Distinct Overall (n=120) | Step-1 Targeted (n=94) | Step-2 Gap (n=26) | Paraphrase False-Veto (n=110) | Negative Controls (n=20) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 5.0% (6/120, 95% CI [2.3%, 10.5%]) | 6.4% (6/94, 95% CI [3.0%, 13.2%]) | 0.0% (0/26, 95% CI [0.0%, 12.9%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 2: + Narrow Technical | 58.3% (70/120, 95% CI [49.4%, 66.8%]) | 74.5% (70/94, 95% CI [64.8%, 82.2%]) | 0.0% (0/26, 95% CI [0.0%, 12.9%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 78.3% (94/120, 95% CI [70.1%, 84.8%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 0.0% (0/26, 95% CI [0.0%, 12.9%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 95.8% (115/120, 95% CI [90.6%, 98.2%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 80.8% (21/26, 95% CI [62.1%, 91.5%]) | 42.7% (47/110, 95% CI [33.9%, 52.1%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 97.5% (117/120, 95% CI [92.9%, 99.1%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 88.5% (23/26, 95% CI [71.0%, 96.0%]) | 43.6% (48/110, 95% CI [34.7%, 53.0%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 96.2% (25/26, 95% CI [81.1%, 99.3%]) | 43.6% (48/110, 95% CI [34.7%, 53.0%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 100.0% (26/26, 95% CI [87.1%, 100.0%]) | 91.8% (101/110, 95% CI [85.2%, 95.6%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |

## Embedder: `text-embedding-3-large@1536` (dim=1536)

Pinned `gbrain` explicit-lane calibrated supersession threshold: `null (uncalibrated)`.

### Cosine Similarity Distributions

| Slice | n | min | p10 | p25 | p50 | p75 | p90 | max | mean |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `distinct_all` | 120 | 0.701 | 0.806 | 0.866 | 0.907 | 0.951 | 0.976 | 0.998 | 0.900 |
| `distinct_step1_targeted` | 94 | 0.786 | 0.864 | 0.886 | 0.928 | 0.957 | 0.981 | 0.998 | 0.920 |
| `distinct_step2_gap` | 26 | 0.701 | 0.757 | 0.781 | 0.831 | 0.873 | 0.903 | 0.926 | 0.826 |
| `true_paraphrase_all` | 110 | 0.487 | 0.702 | 0.809 | 0.921 | 0.957 | 0.972 | 0.990 | 0.869 |
| `negative_control_all` | 20 | 0.836 | 0.862 | 0.890 | 0.908 | 0.925 | 0.934 | 0.944 | 0.904 |

### Live Threshold `same_page_shadow` (cosine >= 0.85)

Colliding pairs at cosine >= 0.85: 95/120 distinct (86 Step-1 targeted, 9 Step-2 gap), 77/110 true paraphrases, 19/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 25.8% (31/120, 95% CI [18.8%, 34.3%]) | 6.3% (6/95, 95% CI [2.9%, 13.1%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 1.3% (1/77, 95% CI [0.2%, 7.0%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 2: + Narrow Technical | 78.3% (94/120, 95% CI [70.1%, 84.8%]) | 72.6% (69/95, 95% CI [62.9%, 80.6%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.9% (3/77, 95% CI [1.3%, 10.8%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 92.5% (111/120, 95% CI [86.4%, 96.0%]) | 90.5% (86/95, 95% CI [83.0%, 94.9%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.9% (3/77, 95% CI [1.3%, 10.8%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.9% (94/95, 95% CI [94.3%, 99.8%]) | 32.7% (36/110, 95% CI [24.7%, 41.9%]) | 46.8% (36/77, 95% CI [36.0%, 57.8%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.9% (94/95, 95% CI [94.3%, 99.8%]) | 33.6% (37/110, 95% CI [25.5%, 42.9%]) | 48.1% (37/77, 95% CI [37.3%, 59.0%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (95/95, 95% CI [96.1%, 100.0%]) | 33.6% (37/110, 95% CI [25.5%, 42.9%]) | 48.1% (37/77, 95% CI [37.3%, 59.0%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (95/95, 95% CI [96.1%, 100.0%]) | 61.8% (68/110, 95% CI [52.5%, 70.4%]) | 88.3% (68/77, 95% CI [79.3%, 93.7%]) | 5.0% (1/20, 95% CI [0.9%, 23.6%]) |

### Live Threshold `capture_near_duplicate` (cosine >= 0.92)

Colliding pairs at cosine >= 0.92: 51/120 distinct (50 Step-1 targeted, 1 Step-2 gap), 56/110 true paraphrases, 6/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 61.7% (74/120, 95% CI [52.7%, 69.9%]) | 9.8% (5/51, 95% CI [4.3%, 21.0%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 1.8% (1/56, 95% CI [0.3%, 9.4%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 2: + Narrow Technical | 97.5% (117/120, 95% CI [92.9%, 99.1%]) | 94.1% (48/51, 95% CI [84.1%, 98.0%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 5.4% (3/56, 95% CI [1.8%, 14.6%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.0% (50/51, 95% CI [89.7%, 99.7%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 5.4% (3/56, 95% CI [1.8%, 14.6%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.0% (50/51, 95% CI [89.7%, 99.7%]) | 25.5% (28/110, 95% CI [18.2%, 34.3%]) | 50.0% (28/56, 95% CI [37.3%, 62.7%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.0% (50/51, 95% CI [89.7%, 99.7%]) | 25.5% (28/110, 95% CI [18.2%, 34.3%]) | 50.0% (28/56, 95% CI [37.3%, 62.7%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (51/51, 95% CI [93.0%, 100.0%]) | 25.5% (28/110, 95% CI [18.2%, 34.3%]) | 50.0% (28/56, 95% CI [37.3%, 62.7%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (51/51, 95% CI [93.0%, 100.0%]) | 43.6% (48/110, 95% CI [34.7%, 53.0%]) | 85.7% (48/56, 95% CI [74.3%, 92.6%]) | 70.0% (14/20, 95% CI [48.1%, 85.5%]) |

### Live Threshold `consolidate_untyped` (cosine >= 0.95)

Colliding pairs at cosine >= 0.95: 31/120 distinct (31 Step-1 targeted, 0 Step-2 gap), 32/110 true paraphrases, 0/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 76.7% (92/120, 95% CI [68.3%, 83.3%]) | 9.7% (3/31, 95% CI [3.3%, 24.9%]) | 0.0% (0/110, 95% CI [0.0%, 3.4%]) | 0.0% (0/32, 95% CI [0.0%, 10.7%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 2: + Narrow Technical | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 96.8% (30/31, 95% CI [83.8%, 99.4%]) | 1.8% (2/110, 95% CI [0.5%, 6.4%]) | 6.3% (2/32, 95% CI [1.7%, 20.1%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (31/31, 95% CI [89.0%, 100.0%]) | 1.8% (2/110, 95% CI [0.5%, 6.4%]) | 6.3% (2/32, 95% CI [1.7%, 20.1%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (31/31, 95% CI [89.0%, 100.0%]) | 12.7% (14/110, 95% CI [7.7%, 20.2%]) | 43.8% (14/32, 95% CI [28.2%, 60.7%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (31/31, 95% CI [89.0%, 100.0%]) | 12.7% (14/110, 95% CI [7.7%, 20.2%]) | 43.8% (14/32, 95% CI [28.2%, 60.7%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (31/31, 95% CI [89.0%, 100.0%]) | 12.7% (14/110, 95% CI [7.7%, 20.2%]) | 43.8% (14/32, 95% CI [28.2%, 60.7%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (31/31, 95% CI [89.0%, 100.0%]) | 23.6% (26/110, 95% CI [16.7%, 32.4%]) | 81.3% (26/32, 95% CI [64.7%, 91.1%]) | 100.0% (20/20, 95% CI [83.9%, 100.0%]) |

## Embedder: `voyage-4@1024` (dim=1024)

Pinned `gbrain` explicit-lane calibrated supersession threshold: `0.95`.

### Cosine Similarity Distributions

| Slice | n | min | p10 | p25 | p50 | p75 | p90 | max | mean |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `distinct_all` | 120 | 0.843 | 0.894 | 0.926 | 0.952 | 0.970 | 0.986 | 0.998 | 0.946 |
| `distinct_step1_targeted` | 94 | 0.843 | 0.914 | 0.939 | 0.956 | 0.972 | 0.991 | 0.998 | 0.953 |
| `distinct_step2_gap` | 26 | 0.870 | 0.880 | 0.886 | 0.922 | 0.946 | 0.961 | 0.975 | 0.919 |
| `true_paraphrase_all` | 110 | 0.748 | 0.868 | 0.924 | 0.966 | 0.986 | 0.991 | 0.998 | 0.944 |
| `negative_control_all` | 20 | 0.875 | 0.917 | 0.935 | 0.951 | 0.961 | 0.970 | 0.971 | 0.944 |

### Live Threshold `same_page_shadow` (cosine >= 0.85)

Colliding pairs at cosine >= 0.85: 119/120 distinct (93 Step-1 targeted, 26 Step-2 gap), 101/110 true paraphrases, 20/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 5.8% (7/120, 95% CI [2.9%, 11.6%]) | 5.0% (6/119, 95% CI [2.3%, 10.6%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 1.0% (1/101, 95% CI [0.2%, 5.4%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 2: + Narrow Technical | 58.3% (70/120, 95% CI [49.4%, 66.8%]) | 58.0% (69/119, 95% CI [49.0%, 66.5%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.0% (3/101, 95% CI [1.0%, 8.4%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 78.3% (94/120, 95% CI [70.1%, 84.8%]) | 78.2% (93/119, 95% CI [69.9%, 84.6%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.0% (3/101, 95% CI [1.0%, 8.4%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 95.8% (115/120, 95% CI [90.6%, 98.2%]) | 95.8% (114/119, 95% CI [90.5%, 98.2%]) | 38.2% (42/110, 95% CI [29.6%, 47.5%]) | 41.6% (42/101, 95% CI [32.5%, 51.3%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 97.5% (117/120, 95% CI [92.9%, 99.1%]) | 97.5% (116/119, 95% CI [92.8%, 99.1%]) | 39.1% (43/110, 95% CI [30.5%, 48.4%]) | 42.6% (43/101, 95% CI [33.4%, 52.3%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 99.2% (118/119, 95% CI [95.4%, 99.9%]) | 39.1% (43/110, 95% CI [30.5%, 48.4%]) | 42.6% (43/101, 95% CI [33.4%, 52.3%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (119/119, 95% CI [96.9%, 100.0%]) | 83.6% (92/110, 95% CI [75.6%, 89.4%]) | 91.1% (92/101, 95% CI [83.9%, 95.2%]) | 0.0% (0/20, 95% CI [0.0%, 16.1%]) |

### Live Threshold `capture_near_duplicate` (cosine >= 0.92)

Colliding pairs at cosine >= 0.92: 94/120 distinct (80 Step-1 targeted, 14 Step-2 gap), 86/110 true paraphrases, 18/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 26.7% (32/120, 95% CI [19.6%, 35.2%]) | 6.4% (6/94, 95% CI [3.0%, 13.2%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 1.2% (1/86, 95% CI [0.2%, 6.3%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 2: + Narrow Technical | 74.2% (89/120, 95% CI [65.7%, 81.2%]) | 67.0% (63/94, 95% CI [57.0%, 75.7%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.5% (3/86, 95% CI [1.2%, 9.8%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 88.3% (106/120, 95% CI [81.4%, 92.9%]) | 85.1% (80/94, 95% CI [76.5%, 90.9%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 3.5% (3/86, 95% CI [1.2%, 9.8%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 97.5% (117/120, 95% CI [92.9%, 99.1%]) | 96.8% (91/94, 95% CI [91.0%, 98.9%]) | 34.5% (38/110, 95% CI [26.3%, 43.8%]) | 44.2% (38/86, 95% CI [34.2%, 54.7%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 98.3% (118/120, 95% CI [94.1%, 99.5%]) | 97.9% (92/94, 95% CI [92.6%, 99.4%]) | 35.5% (39/110, 95% CI [27.1%, 44.7%]) | 45.3% (39/86, 95% CI [35.3%, 55.8%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.9% (93/94, 95% CI [94.2%, 99.8%]) | 35.5% (39/110, 95% CI [27.1%, 44.7%]) | 45.3% (39/86, 95% CI [35.3%, 55.8%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (94/94, 95% CI [96.1%, 100.0%]) | 70.0% (77/110, 95% CI [60.9%, 77.8%]) | 89.5% (77/86, 95% CI [81.3%, 94.4%]) | 10.0% (2/20, 95% CI [2.8%, 30.1%]) |

### Live Threshold `consolidate_untyped` (cosine >= 0.95)

Colliding pairs at cosine >= 0.95: 61/120 distinct (56 Step-1 targeted, 5 Step-2 gap), 68/110 true paraphrases, 11/20 negative controls.

| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |
|---|---:|---:|---:|---:|---:|
| Arm 1: Baseline `claimsDiverge` | 53.3% (64/120, 95% CI [44.4%, 62.0%]) | 8.2% (5/61, 95% CI [3.6%, 17.8%]) | 0.9% (1/110, 95% CI [0.2%, 5.0%]) | 1.5% (1/68, 95% CI [0.3%, 7.9%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 2: + Narrow Technical | 91.7% (110/120, 95% CI [85.3%, 95.4%]) | 83.6% (51/61, 95% CI [72.4%, 90.8%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 4.4% (3/68, 95% CI [1.5%, 12.2%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 3: + Mid-Sentence Proper Noun (Step 1) | 95.8% (115/120, 95% CI [90.6%, 98.2%]) | 91.8% (56/61, 95% CI [82.2%, 96.4%]) | 2.7% (3/110, 95% CI [0.9%, 7.7%]) | 4.4% (3/68, 95% CI [1.5%, 12.2%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 4: + Corpus-DF (`maxDf=1`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.4% (60/61, 95% CI [91.3%, 99.7%]) | 30.0% (33/110, 95% CI [22.2%, 39.1%]) | 48.5% (33/68, 95% CI [37.1%, 60.2%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 4: + Corpus-DF (`maxDf=2`) | 99.2% (119/120, 95% CI [95.4%, 99.9%]) | 98.4% (60/61, 95% CI [91.3%, 99.7%]) | 30.0% (33/110, 95% CI [22.2%, 39.1%]) | 48.5% (33/68, 95% CI [37.1%, 60.2%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 4: + Corpus-DF (`maxDf=3`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (61/61, 95% CI [94.1%, 100.0%]) | 30.0% (33/110, 95% CI [22.2%, 39.1%]) | 48.5% (33/68, 95% CI [37.1%, 60.2%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |
| Arm 4: + Corpus-DF (`maxDf=5`) | 100.0% (120/120, 95% CI [96.9%, 100.0%]) | 100.0% (61/61, 95% CI [94.1%, 100.0%]) | 53.6% (59/110, 95% CI [44.4%, 62.7%]) | 86.8% (59/68, 95% CI [76.7%, 92.9%]) | 45.0% (9/20, 95% CI [25.8%, 65.8%]) |

## Per-Stratum Unconditional Breakdown (Arms 1-3 vs Arm 4 maxDf=2)

| Distinct Stratum | n | Arm 1 Baseline | Arm 2 Narrow Tech | Arm 3 Step 1 Full | Arm 4 Corpus-DF (maxDf=2) |
|---|---:|---:|---:|---:|---:|
| `technical_identifier` | 20 | 0.0% | 100.0% | 100.0% | 100.0% |
| `version_identifier` | 12 | 50.0% | 100.0% | 100.0% | 100.0% |
| `signed_number` | 12 | 0.0% | 100.0% | 100.0% | 100.0% |
| `comparison_operator` | 14 | 0.0% | 100.0% | 100.0% | 100.0% |
| `aligned_slot_label` | 12 | 0.0% | 100.0% | 100.0% | 100.0% |
| `mid_sentence_proper_noun` | 24 | 0.0% | 0.0% | 100.0% | 100.0% |
| `lowercase_rare_word` | 14 | 0.0% | 0.0% | 0.0% | 85.7% |
| `sentence_initial_proper_noun` | 12 | 0.0% | 0.0% | 0.0% | 91.7% |

| Paraphrase Stratum | n | Arm 1 Baseline | Arm 2 Narrow Tech | Arm 3 Step 1 Full | Arm 4 Corpus-DF (maxDf=2) |
|---|---:|---:|---:|---:|---:|
| `ordinary_prose_paraphrase` | 35 | 0.0% | 0.0% | 0.0% | 62.9% |
| `hyphenated_english_compound` | 20 | 0.0% | 10.0% | 10.0% | 25.0% |
| `common_acronym_and_slash_prose` | 15 | 6.7% | 6.7% | 6.7% | 26.7% |
| `shared_proper_noun_paraphrase` | 25 | 0.0% | 0.0% | 0.0% | 52.0% |
| `title_case_paraphrase` | 15 | 0.0% | 0.0% | 0.0% | 26.7% |

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
