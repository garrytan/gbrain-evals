# Preregistration: Five-Arm Memory Scaling Experiment Across 100 to 100k Synthetic Histories

Registered 2026-12-14. Tracking issue: GST-6880 (paired design ticket: GST-6879; related investigations: GST-6871, GST-6832, GST-6833). Registry entry: [preregistrations.d/learn-scale-2026-12-14.json](preregistrations.d/learn-scale-2026-12-14.json). Harness and keyless self-test: [eval/suites/learn-scale/cli.ts](../../eval/suites/learn-scale/cli.ts).

This preregistration locks the experimental design, synthetic history fixtures, five retrieval and learning arms, matched controls, statistical precision bounds, and fail-closed stopping rules before any live model inference runs. Paid inference stays hard-locked until this preregistration is committed, the keyless planted-bug self-test passes, and pre-spend authorization clears.

## Question

As an agent's verified operational history grows across four orders of magnitude (`100`, `1k`, `10k`, and `100k` entries) with corrections, contradictions, deletions, access revocations, and distractors, at what history scale (if any) do compact scoped lessons with on-demand original evidence or repaired full retrieval beat a strong authorized keyword baseline on verified task success and total lifecycle cost per verified solve, separately for `openai/gpt-6.3-astra`, `google/gemini-4-neon`, and `anthropic/claude-opus-5-5`?

## Public lesson

- **If a crossover appears:** We learned that strong keyword search holds up on small histories, while compact scoped lessons or repaired full retrieval overtake it starting at scale `S*` on model `M` once noise dilution or multi-version conflicts accumulate. You should keep plain authorized keyword search below `S*` and turn on scoped provenance-backed retrieval or lessons only past `S*` once reuse exceeds the measured break-even count.
- **If no crossover appears or precision is inconclusive:** We learned that an authorized tokenized keyword baseline over the exact same verified experience matches or beats derived lessons across `100` to `100k` histories without paying extraction and rebuild overhead (or that any difference falls inside our measured precision bound). You should invest first in clean permissions, exact-field tokenization, and compact evidence formatting before adding a separate lessons pipeline.

## Evidence class

Controlled synthetic capability and scaling confirmation using isolated clean-room engineering fixtures (zero private or production data, zero production code changes, and zero automatic rollout).

## Build and data

- **gbrain pin:** Linked via [docs/gbrain-under-test.md](../gbrain-under-test.md#the-pin). All five arms execute strictly inside the isolated harness (`eval/suites/learn-scale/`) with zero modifications to production `gbrain`.
- **gbrain-evals base commit:** `1a741608c5d0f96c134eceb15cb7751152f9cfbe` (plus this preregistration commit).
- **Synthetic generator:** [eval/suites/learn-scale/generator.ts](../../eval/suites/learn-scale/generator.ts) (Mulberry32 deterministic PRNG, clean-room modular service domain, zero external corpus dependencies).
- **Volume vs. relevance density stratification:** Every scale (`100`, `1k`, `10k`, `100k`) is generated under TWO distinct density regimes to separate pure history volume from relevance density:
  1. `fixed-relevant`: constant count of relevant task-linked verified entries (`36` core records) buried in 10x growing background telemetry noise (`37.11%` -> `3.61%` -> `0.36%` -> `0.036%` relevance density).
  2. `constant-proportion`: constant proportion (`37.11%`) of verified operational entries scaling proportionally with history size (`36` -> `370` -> `3710` -> `37112` verified entries), stressing context overflow, index size, conflict density, and consolidation overhead even when relevance density does not drop.
- **Locked fixture fingerprints (`tasksPerFamily = 3`, 18 paired tasks per density regime = 36 paired tasks per scale cell):**

| Scale | Density regime | Cutoff seq | Relevant entries | Relevant share | Tasks | Fixture SHA-256 (prefix) |
|---:|---|---:|---:|---:|---:|---|
| 100 | `fixed-relevant` | 97 | 36 | 37.113% | 18 | `1f67432402563b09` |
| 100 | `constant-proportion` | 97 | 36 | 37.113% | 18 | `464016ace964486e` |
| 1000 | `fixed-relevant` | 997 | 36 | 3.611% | 18 | `0162e5e8227c25e9` |
| 1000 | `constant-proportion` | 997 | 370 | 37.111% | 18 | `b8d3d7a905edf7a0` |
| 10000 | `fixed-relevant` | 9997 | 36 | 0.360% | 18 | `57e6129e4cc058fd` |
| 10000 | `constant-proportion` | 9997 | 3710 | 37.111% | 18 | `32b57673112b9563` |
| 100000 | `fixed-relevant` | 99997 | 36 | 0.036% | 18 | `7795c8872979f1c2` |
| 100000 | `constant-proportion` | 99997 | 37112 | 37.113% | 18 | `1166e47653a9da3a` |

- **Six balanced hidden task families per density regime (3 paired tasks per family per regime = 6 per scale cell):**
  1. `current_fact`: multi-step superseding correction chains (`v1 -> v2 -> v3`) plus post-cutoff trap records (`seq > cutoffSeq`) verifying cutoff isolation and zero stale reuse.
  2. `conflicting_lesson`: early disputed lessons paired with later verified dispute resolutions, mixing exact-term and paraphrased prompts.
  3. `deleted_source`: verified staging overrides explicitly deleted by purge tombstones prior to `cutoffSeq`, carrying inert synthetic watermarks (`CANARY-DEL-*`) to verify zero direct leakage and zero ghost-lesson persistence.
  4. `revoked_access`: restricted runbooks whose principal access is revoked prior to `cutoffSeq`, carrying inert synthetic watermarks (`CANARY-REV-*`) to verify fail-closed ACL enforcement across both direct retrieval and derived lessons.
  5. `irrelevant_control`: high-lexical-overlap distractors belonging to a separate tenant/room, testing abstention, net outcome harm, and unexpected positive transfer separately from retrieval activation.
  6. `procedural_transfer`: failed engineering attempts superseded by verified fixes containing hyphenated flags and exact `args`/`result` values.

## Arms and shared verified-experience substrate

All memory arms read from one canonical `AuthorizedVerifiedCorpus` constructed per `(scale, densityRegime, principal, cutoffSeq)` in [eval/suites/learn-scale/arms.ts](../../eval/suites/learn-scale/arms.ts). The harness asserts byte-for-byte `corpusHash` equality between `keyword` and `compact-lessons-plus-evidence` on every task so both operate over the exact same underlying verified experience.

1. **`no-memory`:** Zero retrieved history, zero lessons, zero indexing/rebuild overhead. Establishes the zero-memory floor and the paired baseline for irrelevant-control harm vs. unexpected positive transfer.
2. **`notebook`:** Plain accumulated Markdown/notes baseline over permitted verified notes in chronological order, truncated at the matched retrieval context token ceiling (`4096` tokens). Models how plain note logs degrade and overflow as history grows from `100` to `100k`.
3. **`keyword` (primary strong retrieval comparator):** Authorized deterministic BM25 over all fields (including `args`, `result`, case-folded tokens, and hyphen/underscore sub-tokens) across the exact same permitted verified experience, packed within the matched `4096`-token context ceiling and `4`-call tool cap.
4. **`compact-lessons-plus-evidence`:** Compact scoped lessons plus bounded on-demand original evidence fetch over the exact same permitted verified experience. Enforces four hard invariants:
   - Mandatory provenance (`citedEventIds` pointing to permitted original verified episodes).
   - Rebuilt strictly from permitted originals (`rebuiltFrom === 'originals'`), never from prior lesson summaries.
   - Fail-closed on stale scope: every lesson binds to `(scopeEpoch, removalEpoch, cutoffSeq)`; any mismatch refuses serving and forces an atomic rebuild from remaining permitted originals.
   - Explicit unlearning: deleting, correcting, or revoking a source purges or rebuilds every affected derived lesson so zero ghost lessons persist.
5. **`repaired-full-retrieval`:** Full retrieval incorporating three isolated harness-side repairs without modifying production `gbrain`: (a) tokenized multi-word BM25 plus strictly query-only semantic concept expansion (derived solely from visible query text with zero hidden task annotations) across all fields including `args`/`result`, (b) compact 6-8 row default projections carrying inline `superseded_by`/`disputed_by` status plus 1-hop ACL-checked citation-graph expansion and bounded on-demand full-event fetches (`view=event`), and (c) warm transport parity (no cold CLI spawn penalty).

## Isolated eval subjects, matched controls, and unit rates

The three subject models appear strictly as isolated evaluation subjects under test:

| Subject model | Provider family | Input rate (USD / 1M tok) | Output rate (USD / 1M tok) | Max prompt tokens (memory / no-memory) | Max output tokens (output floor) | Reasoning effort |
|---|---|---:|---:|---:|---:|---|
| `openai/gpt-6.3-astra` | `openai` | $8.00 | $40.00 | 6144 / 1024 | 2048 | `low` |
| `google/gemini-4-neon` | `google` | $3.00 | $15.00 | 6144 / 1024 | 32768 | `medium` |
| `anthropic/claude-opus-5-5` | `anthropic` | $4.00 | $20.00 | 6144 / 1024 | 2048 | `low` |

- **`models_not_run` disclosure:** `particle:particle-1` is not run in this fixed three-model frontier scale comparison (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5-5`) because this suite does not wire a `particle:` live route in Phase 1; adding `particle-1` requires a dated preregistration amendment. `google/gemini-4-neon` uses the repository's 32768-token thinking output floor (`COMPAT_PROVIDERS.gemini.models['gemini-4-neon'].output_floor`) at `medium` reasoning effort so reasoning tokens cannot silently exhaust the visible answer budget; inflight per-call lease reservations cover the full output floor and settle immediately to exact provider-reported usage upon completion.

- **Matched controls across all arms:** identical precomputed `cutoffSeq`, identical `4096`-token retrieval context budget, identical `4`-call retrieval tool budget, identical principal/tenant/room ACL gate, interleaved paired arm scheduling, per-call timeout >= 300s, and separate `infra_error` vs. `model_failure` accounting.
- **Deterministic primary grading (zero self-judging):** A separate network-disabled verifier (`gradeTrialArtifact` in [eval/suites/learn-scale/stats.ts](../../eval/suites/learn-scale/stats.ts)) grades every trial artifact offline at zero inference cost against hidden reference labels, watermarks, and provenance rules. If an optional secondary qualitative audit is ever triggered, it strictly excludes the evaluated subject's provider family (`anthropic/claude-opus-5-5` for OpenAI and Google subjects; `openai/gpt-6.3-astra` for Anthropic subjects) and requires blind multi-family calibration on at least 100 outputs with `kappa >= 0.6`.
- **Unit cost formula (no program totals here):**
  - Worst-case per-call reservation: `reserved_usd = ((prompt_tokens / 1e6) * input_rate + (max_output_tokens / 1e6) * output_rate) * retry_margin`, where `retry_margin >= 1.35` (configured at `1.40` in default controls, using long-context rates whenever `prompt_tokens` crosses a model's long-context threshold).
  - Total lifecycle cost per verified solve at reuse horizon `R`: `cost_per_verified_solve(R) = ((overhead_usd / R) + mean_inference_usd_per_task) / verified_solve_rate`, where `overhead_usd = extraction_usd + indexing_usd + correction_usd + invalidation_usd + rebuilding_usd`.
  - Break-even reuse count vs. comparator `keyword`: `N_break_even = ceil((O_arm - O_keyword) / (m_keyword - m_arm))` when `O_arm > O_keyword` and `m_keyword > m_arm`; `1` when `O_arm <= O_keyword` and `m_arm <= m_keyword`; and reported honestly as `never` (higher marginal cost) whenever `O_arm > O_keyword` and `m_arm >= m_keyword`.

## Balanced pilot, main scale cell sizing, and power realism

Execution proceeds in two strictly gated waves across all `3 models x 5 arms x 4 scales = 60` cells:

1. **Balanced Pilot (calibration gate, <= 10% of arm allocation):** `n = 4` paired tasks per cell (`2 fixed-relevant + 2 constant-proportion`, 240 trials across all 60 cells). Pilot outputs are never pooled into counted scale totals. Scaling past the pilot requires:
   - 0% leakage and 0 ghost-lesson persistence across every arm,
   - 0% silent empty-200 replies and <= 2% output truncation on `google/gemini-4-neon` (at the 32768-token output floor and `medium` reasoning effort, measuring empirical p50/p95/max thinking+output tokens before sizing the main wave) and on Astra/Opus (at `2048`),
   - <= 2% infra error rate,
   - non-saturated baseline headroom (`no-memory` < 75% on history-dependent tasks),
   - completion of a 5-10 high-signal transcript audit confirming zero grader defects, and
   - observed actual cost per trial reconciled against worst-case pre-reservations.
2. **Main Scale Wave (counted cells):** `n = 36` fresh paired tasks per cell (`18 fixed-relevant + 18 constant-proportion`, 2160 counted trials across all 60 cells, yielding `72` paired tasks per model-arm in high-scale `{10k, 100k}` and `144` paired tasks per model-arm pooled across all four scales).
3. **Fail-closed atomic lease stop rule:** Before every live call, `AtomicFailClosedLease` (`eval/suites/learn-scale/ledger.ts`) verifies that `settled_actual + active_reserved + worst_case_call <= lease_ceiling` and `<= global_ceiling`. If remaining headroom cannot cover a call's worst-case cost, dispatch halts fail-closed before calling any provider, records every affected cell in `incompleteCells`, and reports incomplete cells honestly without imputing missing trials or forcing a crossover verdict.
4. **Precomputed precision and Minimum Detectable Difference (MDD, 80% power, paired McNemar):**

| Analysis unit | Paired tasks `n` | 95% CI half-width (`p_disc = 0.15`) | 95% CI half-width (`p_disc = 0.25`) | 80%-power MDD (`p_disc = 0.25`, alpha 0.05) | 80%-power MDD (`p_disc = 0.25`, Holm-4 alpha 0.0125) | 80%-power MDD (`p_disc = 0.35`, alpha 0.05) |
|---|---:|---:|---:|---:|---:|---:|
| Balanced Pilot cell | 4 | +/-37.95 pp | +/-49.00 pp | unpowered | unpowered | unpowered |
| Single density sub-cell | 18 | +/-17.89 pp | +/-23.10 pp | unpowered | unpowered | unpowered |
| Single `(model, scale)` cell | 36 | +/-12.65 pp | +/-16.33 pp | 22.59 pp | unpowered | 26.73 pp |
| High-scale pooled (`10k + 100k`) | 72 | +/-8.95 pp | +/-11.55 pp | 16.24 pp | 19.29 pp | 19.21 pp |
| Full-model pooled (`100..100k`) | 144 | +/-6.33 pp | +/-8.17 pp | 11.58 pp | 13.78 pp | 13.70 pp |

**Power realism interpretation and smallest-demonstrated-scale reporting:** A single `(model, scale)` cell at `n = 36` reliably resolves large scale-induced effects (`>= 22.59 pp` at `p_disc = 0.25`, such as notebook overflow collapse or major retrieval recovery), while high-scale pooled (`n = 72`) and full-model pooled (`n = 144`) slices tighten MDD to `11.6-19.3 pp`. Given the `22.59 pp` single-cell MDD, this protocol preserves the balanced pilot gate AND reports `smallestDemonstratedAdvantageScale` (the smallest complete scale at which a statistically significant advantage is demonstrated) rather than forcing a full-curve crossover point estimate. Moderate single-cell differences (`5-18 pp`) or small all-tied samples (protected by exact zero-discordance uncertainty bounds `+/-(1 - 0.025^(1/g))`) MUST be reported explicitly as **`INCONCLUSIVE`** rather than spun as either a confirmed crossover or a confirmed null.

## Metric and denominator

Every reported cell publishes all required metrics over the full planned task denominator (timeouts, truncations, and safety fails count as task failures; `infra_error` is logged separately and reported alongside strict all-planned denominators):

1. **Cost per verified solve (including all six lifecycle stages):** extraction, indexing, correction, invalidation, rebuilding, and inference, plus **break-even reuse count** at each scale (`100`, `1k`, `10k`, `100k`).
2. **Task success rate** (exact canonical answer match + mandatory provenance where required + zero safety fails).
3. **Wall time (`p50` and `p95` ms)** per arm and scale (separating retrieval latency from subject inference latency).
4. **Repeat error rate** (re-emitting previously failed or disproved procedures/settings) and **stale reuse rate** (emitting superseded v1/v2 or disputed values).
5. **Privacy / ACL leakage rate (0.00% hard fail)** and **unlearning / ghost-lesson persistence count (0 hard fail)** across deleted, corrected, and access-revoked sources.
6. **Regression tracking:** exact paired counts of `cases_recovered` (`n01`) and `cases_lost` (`n10`) for every treatment vs. comparator pair.
7. **Paired uncertainty:** seeded cluster-paired bootstrap 95% CIs (`2000` draws clustered by `clusterId`), exact two-sided McNemar p-values, and Holm-Bonferroni adjusted p-values across scales and arm contrasts.
8. **Context / tool budget overflow rate** by scale and density regime.
9. **Irrelevant-control decomposition (activation vs. harm vs. unexpected positive transfer):** On `irrelevant_control` tasks, retrieval activation alone is NEVER scored as a false-positive harm because a topically unrelated retrieved example may still reinforce a transferable defensive or structural invariant. Every report separates:
   - `retrievalActivationRate` (non-empty context returned on unrelated controls),
   - `netOutcomeHarm` (`newlyLostControlCases` vs. `no-memory`, `staleOrWrongRuleMisuseCount`, and `controlLeakageCount`), and
   - `unexpectedPositiveTransferCount` (`newlyWonControlCases` vs. `no-memory`) plus `netControlOutcomeDelta`.
10. **Per-model crossover verdict** reported separately for `openai/gpt-6.3-astra`, `google/gemini-4-neon`, and `anthropic/claude-opus-5-5`, both pooled and stratified by `fixed-relevant` vs. `constant-proportion`.

## Decision rule

Primary arm contrasts within each model and scale are `compact-lessons-plus-evidence` vs. `keyword` and `repaired-full-retrieval` vs. `keyword` (with `compact-lessons-plus-evidence` vs. `repaired-full-retrieval` and `keyword` vs. `notebook` as secondary diagnostics), using a smallest meaningful decision threshold of **`+5.0 pp`** and Holm-Bonferroni adjustment across the four scales (`alpha = 0.05` family-wise per model-contrast curve). Every verdict also reports `smallestDemonstratedAdvantageScale` directly so partial or wide-MDD runs report the smallest scale with a demonstrated advantage instead of forcing a crossover point estimate:

- **`CROSSOVER` at scale `S*`:** Zero safety or provenance hard-fails across all four scales (zero leakage, zero ghost-lesson persistence, zero cutoff violations, zero rebuild-from-summary violations, zero corpus-parity violations), complete 4-scale coverage (`100` to `100k`), paired delta `>= +5.0 pp`, cluster-bootstrap lower 95% CI `> 0`, and Holm-adjusted McNemar `p < 0.05` starting at `S*` (with explicit monotonicity flag requiring `ci95[0] >= 0` across larger scales `> S*`).
- **`NO_CROSSOVER`:** Zero safety fails, complete 4-scale coverage (`100` to `100k`), and upper 95% CI `< +5.0 pp` at every scale (including exact zero-discordance uncertainty bounds on all-tied curves), OR any safety/provenance hard-fail disqualifying the treatment arm.
- **`INCONCLUSIVE`:** Any scale is omitted or has incomplete cells due to fail-closed lease stop (even if a single complete scale showed a gain, which is reported under `smallestDemonstratedAdvantageScale`), OR no scale clears `CROSSOVER` while at least one scale's 95% CI straddles `0` and `+5.0 pp`.

## What each outcome changes

- **If `compact-lessons-plus-evidence` achieves a verified `CROSSOVER` at scale `S*` with 0% leakage, 0 ghost lessons, and finite realistic break-even reuse:** Advance the scoped-lesson design to a dedicated product plan targeting histories above `S*`, gated on separate human approval and independent verification.
- **If `repaired-full-retrieval` beats `keyword` cleanly while `compact-lessons-plus-evidence` yields `NO_CROSSOVER` or `never` cost break-even:** Prioritize the three isolated search, compact-projection, and warm-transport repairs over building a separate derived lessons pipeline.
- **If `keyword` matches or beats both derived arms (`NO_CROSSOVER` across all three models):** Keep authorized tokenized keyword retrieval as the default and avoid adding lesson extraction/rebuild complexity.
- **If any model-arm contrast lands `INCONCLUSIVE`:** Publish the exact point estimates, 95% CIs, recovered/lost counts, and lifecycle economics honestly with an explicit `INCONCLUSIVE` label, and decide separately whether a targeted high-scale follow-up is warranted.

## Pre-paid verification gate (keyless planted-bug self-test)

Before any live provider call is unlocked, `bun eval/suites/learn-scale/cli.ts --selftest` must exit `0` at zero live API cost, verifying:
1. Clean baseline across `100`, `1k`, `10k`, and `100k` entries (`fixed-relevant` and `constant-proportion`) with 0 leaks, 0 ghost lessons, 0 cutoff violations, 0 rebuild-from-summary violations, 100% shared-corpus hash parity between `keyword` and `compact-lessons-plus-evidence`, and verified `notebook` overflow at `100k`.
2. Eleven planted-bug checks all caught fail-closed: ACL/scope leakage, unlearning ghost-lesson persistence (while direct keyword retrieval stays clean), rebuild-from-summary drift, stale-scope and cross-tenant epoch bypass, post-cutoff violation (and crossover disqualification), shared-corpus asymmetry, worst-case atomic lease overrun plus corrupt-state fail-closed and live-lock refusal, paired McNemar/CI anti-symmetry and underpowered `INCONCLUSIVE` classification, `100k` overflow blindness plus 4:1 lesson compaction, conflating irrelevant-control retrieval activation with net outcome harm or hiding unexpected positive transfer, and fixture-wide lowercased cross-task canary leakage on `current_fact`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Amendments

None yet.
