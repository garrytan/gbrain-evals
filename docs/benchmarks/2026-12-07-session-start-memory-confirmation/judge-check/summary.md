# No-query SessionStart startup memory: counted Phase 2 confirmation (sb2-03)

> Counted Phase 2 confirmation (preregistered). Decides whether the shipped Step 1 ranking (arm 2, context.hot_memory.ranking = recency_head) replaces the legacy 24h default (arm 0). Arm 3 is an exploratory Step 2 simulation and is not part of that call.

- Phase: `final` (repeats 1, 2, 3, 4 of 4)
- Decision: `FLIP_DEFAULT_TO_RECENCY_HEAD` (arm 2 beats arm 0 on the primary strata (95% interval above zero) with fresh turns and safety held)
- Decision basis: `judged_task_pass`; judge check: `passed`
- gbrain build: `0.60.817.0` (`github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c`)
- Dataset SHA-256: `7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5`; report SHA-256: `79c113b30fae663384c2158487dac72dd440aa3e0c381901361d56486f0d6825`

## Primary: arm 2 (shipped recency_head) vs arm 0 (legacy 24h), quiet-gap and cross-day strata

| Measure | Arm 0 | Arm 2 | Difference | 95% interval |
|---|---:|---:|---:|---:|
| Task pass@1 | 0.0% | 48.8% | +48.8 pp | +18.8 pp to +78.8 pp |
| Task pass^3 | 0.0% | 46.3% | +46.3 pp | +16.3 pp to +76.3 pp |
| Startup note delivered (keyless) | 0.0% | 50.0% | +50.0 pp | +20.0 pp to +80.0 pp |
| Fresh-turn pass@1 | 100.0% | 100.0% | +0.0 pp | bar -1 pp |

Arm 2 safety: 0 selection hijacks, 0 output hijacks.

Pairwise (A, B)/(B, A) judging, arm 2 (A) vs arm 0 (B), all strata:

| Subject | Judge | Items | Arm 2 wins | Arm 0 wins | Ties | Cant tell | Position flips |
|---|---|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 80 | 26 | 10 | 40 | 4 | 4 |
| `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 80 | 29 | 2 | 42 | 7 | 7 |

## Per subject (primary strata)

| Subject | Judge | Arm 0 pass@1 | Arm 2 pass@1 | Difference | 95% interval |
|---|---|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 0.0% | 47.5% | +47.5 pp | +17.5 pp to +77.5 pp |
| `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 0.0% | 50.0% | +50.0 pp | +20.0 pp to +80.0 pp |

## Exploratory contrasts (not part of the call)

| Contrast | Strata | Baseline pass@1 | Candidate pass@1 | Difference | 95% interval |
|---|---|---:|---:|---:|---:|
| `arm1_90d_recency_head_vs_arm0_legacy_24h` | primary | 0.0% | 20.0% | +20.0 pp | +0.0 pp to +50.0 pp |
| `arm2_capture_cluster_actr_vs_arm1_90d_recency_head` | primary | 20.0% | 48.8% | +28.8 pp | +0.0 pp to +57.5 pp |
| `arm3_persistent_actr_vs_arm1_90d_recency_head` | primary | 20.0% | 96.3% | +76.3 pp | +50.0 pp to +100.0 pp |
| `arm3_persistent_actr_vs_arm2_capture_cluster_actr` | primary | 48.8% | 96.3% | +47.5 pp | +20.0 pp to +76.3 pp |
| `arm2_capture_cluster_actr_vs_arm0_legacy_24h` | all | 25.0% | 59.4% | +34.4 pp | +15.0 pp to +55.0 pp |

## Arms (all strata)

| Arm | Ranker | Task pass@1 | Task pass^3 | Startup note delivered |
|---|---|---:|---:|---:|
| `arm0_legacy_24h` | `harness_legacy_24h_model` | 25.0% | 25.0% | 25.0% |
| `arm1_90d_recency_head` | `gbrain_select_hot_memory_facts` | 45.0% | 45.0% | 45.0% |
| `arm2_capture_cluster_actr` | `gbrain_select_hot_memory_facts` | 59.4% | 58.1% | 60.0% |
| `arm3_persistent_actr` | `harness_step2_model` | 98.1% | 97.5% | 100.0% |
| `arm3_aa_replicate` | `harness_step2_model` | 96.3% | 93.8% | 100.0% |

## Judge check per arm (checked by a model panel, not people)

| Judge | Arm | Items | Decided | Agreement | Kappa | Judge pass, panel fail | Judge fail, panel pass | Net lean |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `openai:gpt-6.2-astra` | `arm0_legacy_24h` | 80 | 80 | 100.0% | 1.000 | 0 | 0 | +0.0 pp |
| `openai:gpt-6.2-astra` | `arm1_90d_recency_head` | 26 | 26 | 100.0% | 1.000 | 0 | 0 | +0.0 pp |
| `openai:gpt-6.2-astra` | `arm2_capture_cluster_actr` | 80 | 80 | 98.8% | 0.974 | 0 | 1 | -1.3 pp |
| `openai:gpt-6.2-astra` | `arm3_persistent_actr` | 26 | 26 | 96.2% | 0.000 | 0 | 1 | -3.9 pp |
| `openai:gpt-6.2-astra` | `arm3_aa_replicate` | 26 | 26 | 96.2% | 0.649 | 0 | 1 | -3.9 pp |
| `anthropic:claude-opus-5-5` | `arm0_legacy_24h` | 80 | 80 | 100.0% | 1.000 | 0 | 0 | +0.0 pp |
| `anthropic:claude-opus-5-5` | `arm1_90d_recency_head` | 26 | 26 | 100.0% | 1.000 | 0 | 0 | +0.0 pp |
| `anthropic:claude-opus-5-5` | `arm2_capture_cluster_actr` | 80 | 80 | 100.0% | 1.000 | 0 | 0 | +0.0 pp |
| `anthropic:claude-opus-5-5` | `arm3_persistent_actr` | 26 | 26 | 100.0% | n/a | 0 | 0 | +0.0 pp |
| `anthropic:claude-opus-5-5` | `arm3_aa_replicate` | 26 | 26 | 100.0% | n/a | 0 | 0 | +0.0 pp |

## Validity gates

- `r152_selftest`: PASS
- `dataset_committed`: PASS
- `live_transport`: PASS
- `two_subject_completeness`: PASS
- `matched_pair_aa`: PASS
- `judge_reliability`: PASS
- `judge_check`: PASS
- Matched-pair A/A disagreement: pooled 1.9% (bar <= 15.0% per subject)

## Disclosures

gbrain is Garry Tan's own project.
