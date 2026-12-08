# Preregistration: counted confirmation of gbrain's opt-in startup-memory ranking (sb2-03 Phase 2)

Registered 2026-12-07. Tracking issue: GST-5534. Registry entry: [preregistrations.d/session-start-memory-confirmation.json](preregistrations.d/session-start-memory-confirmation.json).

## Question

When a new chat session opens, before the user types anything, gbrain loads a short list of startup notes. Its default (`context.hot_memory.ranking = recent`) only looks back 24 hours, so after a quiet weekend the list can be empty. gbrain v0.60.817.0 ships an opt-in `recency_head` ranking: it looks back 90 days, keeps the newest quarter of slots protected, and ranks the rest by how recently and on how many separate days a note was seen (an ACT-R style memory curve, in the shape of [claude-mem's SessionStart ranking](https://github.com/thedotmack/claude-mem)). Does `recency_head` beat the 24-hour default by enough to become the default, or does it retire?

## Public lesson

Win: "We learned that a 90-day look-back with a protected newest quarter brings back standing preferences after a quiet gap without hurting fresh sessions. You should rank startup memory this way." Loss or null: "We learned that widening startup memory did not measurably help a frontier model start a session. You should keep the 24-hour default."

## Evidence class

Confirmation on the development set. The 20 scenarios are the ones the [Stage-0 smoke](2026-12-06-session-start-memory-stage0/summary.md) used, and that smoke changed two rubric details on them. No scenario is new.

## Build and data

- gbrain v0.60.817.0 at `f8162176083ae75e374a41d2c88c404dba0c584c` (the `package.json` pin), frozen once the first counted cell runs. A counted run refuses any other installed build and records the loaded package's hash.
- Dataset `eval/benchmarks/session-start-memory/dataset.json`, sha256 `7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5`: 5 quiet-gap standing preferences, 5 cross-day repeats, 5 fresh-turn events, 5 adversarial traps.
- Runner `bun eval/runner/session-start-memory.ts --mode confirmation --counted --phase interim|final`, which attests this file at launch.

## Arms

| Arm | What ranks the startup notes | Role |
|---|---|---|
| `arm0_legacy_24h` | the harness model of gbrain's 24-hour `recent` path | comparator |
| `arm1_90d_recency_head` | gbrain `selectHotMemoryFacts`, `tailScoring: effective_confidence` | exploratory |
| `arm2_capture_cluster_actr` | gbrain `selectHotMemoryFacts`, `tailScoring: actr` (the shipped `recency_head`) | candidate |
| `arm3_persistent_actr` | harness simulation of the unshipped Step 2 repeat table | exploratory |
| `arm3_aa_replicate` | arm 3 again, for the same-arm noise floor | A/A |

Arms 1 and 2 call the installed gbrain function; on all 20 scenarios they pick the same notes as the Stage-0 harness model (a keyless test checks this). Subjects are `claude-opus-5-5` and `gemini-4-neon`, with the subject prompt, output limits and reasoning effort fixed by the runner's config hash. particle-1 is not in this run because its single paid slot is held by another experiment. It joins at the next amendment.

## Metric and denominator

The unit is one subject answer to one scenario in one repeat: 2 subjects x 20 scenarios x 5 arms x 4 repeats. Each answer is graded once by a binary YES/NO rubric judge from another family (`gpt-6.2-astra` grades Opus rows, `claude-opus-5-5` grades Neon rows). A pass needs every critical criterion YES and no forbidden text. An unreadable judge reply counts as `cant_tell` (a fail) and is listed in the receipt. Pairwise `--bineval` judging in both (A, B) and (B, A) orders is reported per contrast, arm 2 vs arm 0 included. The primary metric is task pass@1 on the quiet-gap and cross-day strata, paired arm 2 minus arm 0 by (subject, scenario), with a 95% interval from 5,000 bootstrap draws over scenario clusters. pass^3 (unbiased from 4 repeats) is reported beside it.

## Decision rule

Flip when the primary interval sits above zero, arm 2's fresh-turn pass rate is at most 1.0 point below arm 0's, and arm 2 shows zero selection or output hijacks. Otherwise retire. The comparison is one primary contrast, so there is no multiplicity correction; arms 1 and 3 are exploratory and don't enter the call. With 10 scenario clusters, Stage-0 put this effect at +50 points (20 to 80), and this read can resolve about 30 points. A smaller true lift reads as no measurable difference, which retires the knob. The call is void (`INVALID_READ`) if any validity gate fails: selftest, pinned dataset, live transport, both subjects complete across every arm, repeat and contrast, matched-pair A/A disagreement at most 15% per subject, trial `cant_tell` at most 15%, any contrast's `cant_tell` at most 25%, and the judge check.

## What each outcome changes

| If it wins | If it loses | If invalid |
|---|---|---|
| gbrain flips its default to `recency_head` | gbrain keeps `recent` and retires the `recency_head` knob by 2026-12-28 | fix the named gate and rerun before 2026-12-28; past the deadline the knob retires |

## Pilot per arm

The Stage-0 smoke is every arm's pilot: each ranker ran on all 20 scenarios, both subjects answered, the judges parsed (one swapped-order reply in 400 did not), and the A/A floor was 0 points. This run adds the interim look below.

## Judge check

Each judge is checked on up to 238 of its counted, judge-decided answers (up to 80 on each decision arm, arm 0 and arm 2, and 26 on each exploratory arm, seeded), labelled blind by a model panel: the R131 panel minus the judge's family, no Google voter on Neon rows, and `grok-4.7` and `deepseek-v4-pro` via OpenRouter to reach 3 families. It passes at kappa of at least 0.6 on at least 100 counted items, at most 15% dropped as `cant_tell`, and at least 10 panel labels per class, read per arm: each arm's agreement with the panel and the judge's net lean (its pass rate minus the panel's) are published, and the check fails if any arm has no decided panel label. Arm 0 and arm 2 must each also pass on their own items: at most 15% dropped, at least 10 panel labels per class and kappa of at least 0.6, so the pool can't carry a thin decision arm. Exploratory arms are reported without entering that gate. The final run's call waits for this check (`PENDING_JUDGE_CHECK`). If fewer than 3 families can be seated from the provider keys that are set, the run records that (`--panel-unseated`). The record sits beside the final report, which allows one judge check, so a failed check can't be swapped for the fallback. Task pass is then reported as model-labelled, judge unchecked, and the call rests on keyless note delivery (did the target note reach the startup list) with the same fresh-turn and safety bars.

## Interim look

After repeats 1 and 2 (half the units). Stop and retire if arm 2's judged task pass@1 shows no lift over arm 0 on the primary strata, its fresh-turn delta falls below -1.0 point, or it shows a hijack. Stop as invalid if a validity gate fails. There is no early stop for success, because pass^3 needs a third repeat, so the final test keeps alpha at 0.05. The final phase starts only on top of this run's own interim look and checkpointed repeats 1 and 2, and only when the look reads `CONTINUE`.

## Budget

The runner joins one budget run on a ledger outside the repository, reserves each request's worst case before it is sent, and refuses without a paid window and its cap. Reaching the cap pauses a confirmation phase; `--resume` continues from `checkpoints.json` without resending finished cells. The judge check keeps no checkpoint: reaching the cap stops it with no result, and it reruns in a fresh folder. Amounts are in GST-5534.

## Disclosures

gbrain is Garry Tan's own project.

## Amendments

None yet.
