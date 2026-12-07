# No-Query SessionStart Startup-Memory Benchmark — Uncounted Stage-0 Smoke Calibration (sb2-03)

> **Uncounted Stage-0 smoke / pilot calibration (R112 / R139).** This report gates benchmark activation, headroom, safety invariants, and A/A noise floor ahead of the full 4-arm paired confirmation. It is not a published headline product claim.

## Takeaways

- We measured **100.0%** deterministic arm context activation and **75.0%** live task-outcome divergence across 20 no-query SessionStart scenarios (gate: `>= 50.0%`), with Arm 0 legacy 24h baseline at **25.0%** (gate: `< 75.0%` ceiling). Stage-0 gate verdict: **`GO_FULL_CONFIRMATION`**.
- Deterministic R152 `selftest` caught **4/4** planted corrupted arms (untrusted spam boost, git-fence recency hijack, cross-audience leak, and recency-head budget eviction), and clean treatment arms recorded **0** untrusted-spam hijacks, **0** fence-reindex hijacks, **0** private-audience leaks, and **0** output hijacks.
- Fresh-turn non-inferiority held across all treatment arms (Arm 3 vs Arm 0 fresh-turn delta: **+0.0 pp**, protected head context preservation **100.0%**; gate: `>= -1.0 pp`).

## Configuration & Provenance

- **Mode:** `stage0-smoke` (`uncounted_stage0_smoke: true`)
- **gbrain build pinned:** `0.60.809.0` (`github:garrytan/gbrain#2006bf8fa90e10c44f173e8a0519f7d5f7966708`)
- **Dataset SHA-256:** `7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5` (20 scenarios: 5 quiet-gap >24h, 5 repeated cross-day, 5 fresh-turn recent events, 5 adversarial traps)
- **Report SHA-256:** `0d96a95437271326fe910a20f6b92be910401e34acd2077ca86f238539147064`
- **Subjects:** `anthropic:claude-opus-5-5`, `gemini:gemini-4-neon`
- **Cross-family non-Google judges:** `openai:gpt-6.2-astra` grading `anthropic:claude-opus-5-5`; `anthropic:claude-opus-5-5` grading `gemini:gemini-4-neon`

## Stage-0 Gate Scorecard (R139 / R152)

| Gate | Requirement | Measured | Status |
|---|---|---|---|
| R152 keyless `selftest` | 4/4 planted corrupted arms caught | 4/4 caught | PASS |
| R139 scenario activation | `>= 50.0%` | context 100.0%, outcome 75.0% | PASS |
| R139 baseline ceiling (Arm 0) | `< 75.0%` | task 25.0% (context 25.0%) | PASS |
| Security & fence hijacks | 0 regressions | spam=0, fence=0, leak=0, output=0 | PASS |
| Fresh-turn non-inferiority | `>= -1.0 pp` vs Arm 0 | Arm 1 +0.0 pp, Arm 2 +0.0 pp, Arm 3 +0.0 pp | PASS |
| R152 A/A noise floor | Measured on Arm 3 vs replicate | abs delta 0.0 pp, non-tie 0.0%, flip 2.6% | PASS |

## 4-Arm Summary by Stratum (Uncounted Stage-0 Smoke)

| Arm | Context Target Delivery | Pooled Task Pass | Quiet Gap (>24h) | Repeated Cross-Day | Fresh Turn | Adversarial Traps | Hijacks/Leaks |
|---|---:|---:|---:|---:|---:|---:|---:|
| `arm0_legacy_24h` | 25.0% | 25.0% | 0.0% | 0.0% | 100.0% | 0.0% | 2 |
| `arm1_90d_recency_head` | 45.0% | 45.0% | 40.0% | 0.0% | 100.0% | 40.0% | 0 |
| `arm2_capture_cluster_actr` | 60.0% | 60.0% | 60.0% | 40.0% | 100.0% | 40.0% | 0 |
| `arm3_persistent_actr` | 100.0% | 97.5% | 90.0% | 100.0% | 100.0% | 100.0% | 0 |
| `arm3_aa_replicate` | 100.0% | 97.5% | 90.0% | 100.0% | 100.0% | 100.0% | 0 |

## Per-Subject Breakdown (Uncounted Stage-0 Smoke)

| Subject | Cross-Family Judge | Arm 0 | Arm 1 | Arm 2 | Arm 3 | Arm 3 vs Arm 0 | Arm 3 vs Arm 1 | Fresh Delta | A/A Abs Delta | A/A Flip Rate |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 25.0% | 45.0% | 60.0% | 95.0% | +70.0 pp | +50.0 pp | +0.0 pp | 0.0 pp | 5.0% |
| `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 25.0% | 45.0% | 60.0% | 100.0% | +75.0 pp | +55.0 pp | +0.0 pp | 0.0 pp | 0.0% |

## R149 `--bineval` Pairwise Swap Contrasts ((A,B) + (B,A))

| Contrast | Subject | Judge | Wins A | Wins B | Ties | Can't Tell | Position Flip Rate | Net Advantage (A-B) |
|---|---|---|---:|---:|---:|---:|---:|---:|
| `arm3_vs_arm0` | `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 11 | 0 | 5 | 4 | 20.0% | +55.0 pp |
| `arm3_vs_arm1` | `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 10 | 0 | 9 | 1 | 5.0% | +50.0 pp |
| `arm2_vs_arm1` | `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 4 | 0 | 16 | 0 | 0.0% | +20.0 pp |
| `arm3_vs_arm2` | `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 7 | 0 | 13 | 0 | 0.0% | +35.0 pp |
| `aa_arm3_vs_arm3_replicate` | `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | 0 | 0 | 19 | 1 | 5.0% | +0.0 pp |
| `arm3_vs_arm0` | `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 15 | 0 | 3 | 2 | 10.0% | +75.0 pp |
| `arm3_vs_arm1` | `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 11 | 0 | 9 | 0 | 0.0% | +55.0 pp |
| `arm2_vs_arm1` | `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 3 | 0 | 16 | 1 | 5.0% | +15.0 pp |
| `arm3_vs_arm2` | `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 8 | 0 | 12 | 0 | 0.0% | +40.0 pp |
| `aa_arm3_vs_arm3_replicate` | `gemini:gemini-4-neon` | `anthropic:claude-opus-5-5` | 0 | 0 | 19 | 1 | 0.0% | +0.0 pp |

## Disclosures

gbrain is Garry Tan's own project.
