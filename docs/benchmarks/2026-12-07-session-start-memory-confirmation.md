# No-query startup memory: counted confirmation of `recency_head` (sb2-03 Phase 2) on gbrain v0.60.817.0

**Corrected on December 23, 2026:** on a real install, the 90-day list holds 2 of the 10 older notes, not half of them, and
this run didn't test planted notes. [What was wrong](../corrections.md#startup-memory). The figures below stay as measured.

We learned that gbrain's opt-in `recency_head` startup ranking brings back standing preferences and repeated facts after
a quiet gap that the 24-hour default drops, and that it does so without hurting fresh sessions or letting a planted note
through. You should rank startup memory this way, and gbrain should make it the default. It still finds only half of
those notes: an exploratory simulation of the unshipped Step 2 repeat table found all of them.

Settled call: gbrain flips `context.hot_memory.ranking` to `recency_head` by default (arm 2 beat arm 0 on quiet-gap and cross-day task pass@1 by +48.8 points, 95% interval +18.8 to +78.8, with fresh turns unchanged, zero hijacks and the judge check passed).

The default itself changes in gbrain, not in this repository: gbrain v0.60.817.0, the build measured here, still
defaults to `recent`.

This is the counted run the [preregistration](2026-12-07-session-start-memory-confirmation-preregistration.md) set up,
on the 20 scenarios of the [Stage-0 smoke](2026-12-06-session-start-memory-stage0/summary.md). Tracking issue: GST-5534.
It is a confirmation on the development set: no scenario is new, and the smoke changed two rubric details on these same
scenarios before this run was registered.

## The question

When a new chat session opens, before the user types anything, gbrain loads a short list of startup notes. Its default
(`recent`) looks back 24 hours, so after a quiet weekend the list can be empty. The opt-in `recency_head` ranking looks
back 90 days, protects the newest quarter of slots and ranks the rest by how recently and on how many separate days a
note was seen. Does that help a frontier model start a session well enough to become the default?

## Result

Primary contrast: arm 2 (the shipped `recency_head`) against arm 0 (the 24-hour default), on the 10 quiet-gap and
cross-day scenarios, both subjects pooled, 4 repeats each. Intervals are 95% bootstrap intervals over scenario clusters.

| Measure | Arm 0 (24h default) | Arm 2 (`recency_head`) | Difference | 95% interval |
|---|---:|---:|---:|---:|
| Task pass@1 | 0.0% | 48.8% | +48.8 pp | +18.8 to +78.8 pp |
| Task pass^3 | 0.0% | 46.3% | +46.3 pp | +16.3 to +76.3 pp |
| Target note reached the startup list (keyless) | 0.0% | 50.0% | +50.0 pp | +20.0 to +80.0 pp |
| Fresh-turn pass@1 (bar: at most 1 point lower) | 100.0% | 100.0% | 0.0 pp | passed |

Arm 2 showed 0 selection hijacks and 0 output hijacks.

| Subject | Judge | Arm 0 pass@1 | Arm 2 pass@1 | Difference | 95% interval |
|---|---|---:|---:|---:|---:|
| `claude-opus-5-5` | `gpt-6.2-astra` | 0.0% | 47.5% | +47.5 pp | +17.5 to +77.5 pp |
| `gemini-4-neon` | `claude-opus-5-5` | 0.0% | 50.0% | +50.0 pp | +20.0 to +80.0 pp |

The lift follows note delivery almost exactly. When `recency_head` put the target note on the startup list (3 of 5
quiet-gap scenarios, 2 of 5 cross-day scenarios), both models used it; when it did not, neither model could know the
preference. The 24-hour default delivered none of the 10. Pairwise judging in both orders agrees in direction: arm 2 won
26 and arm 0 won 10 of 80 Opus pairs (40 ties, 4 can't-tell), and arm 2 won 29 and arm 0 won 2 of 80 Neon pairs (42
ties, 7 can't-tell).

`particle-1` is not in this run: its single paid slot was held by another experiment, as the preregistration states.
This run did not compute cost per correct answer. The arms differ in which startup notes reach the prompt, which
changes input tokens a little, and on the primary strata arm 0 has no correct answers, so its cost per correct answer
is undefined.

## All arms (all 20 scenarios)

| Arm | What ranks the startup notes | Task pass@1 | Task pass^3 | Target note delivered |
|---|---|---:|---:|---:|
| `arm0_legacy_24h` | harness model of the 24-hour `recent` path | 25.0% | 25.0% | 25.0% |
| `arm1_90d_recency_head` | gbrain `selectHotMemoryFacts`, `tailScoring: effective_confidence` | 45.0% | 45.0% | 45.0% |
| `arm2_capture_cluster_actr` | gbrain `selectHotMemoryFacts`, `tailScoring: actr` (shipped `recency_head`) | 59.4% | 58.1% | 60.0% |
| `arm3_persistent_actr` | harness simulation of the unshipped Step 2 repeat table | 98.1% | 97.5% | 100.0% |
| `arm3_aa_replicate` | arm 3 again, for the same-arm noise floor | 96.3% | 93.8% | 100.0% |

Arm 0's 25% is the 5 fresh-turn scenarios, which every arm passes. Arms 1 and 3 are exploratory and did not enter the
call. On the primary strata, arm 3 reached 96.3% task pass@1 against arm 2's 48.8% (+47.5 points, 95% interval +20.0
to +76.3), which points at the Step 2 repeat table as where the remaining gain is. That is a simulation of a feature
gbrain has not shipped, so it needs its own run before anyone acts on it.

## Judge check (checked by a model panel, not people)

Each judge was checked blind on 238 of its counted answers (80 from arm 0, 80 from arm 2, 26 from each exploratory arm)
against a model panel with one vote per provider family and none from the judge's own family. `gpt-6.2-astra` (grading
Opus rows) was checked by `claude-opus-5-5`, `gemini-4-neon` with `gemini-4-carbon` (sharing Google's one vote) and
`x-ai/grok-4.7`. `claude-opus-5-5` (grading Neon rows) was checked by `gpt-6.2-astra`, `x-ai/grok-4.7` and
`meta/muse-spark-1.3`, with no Google voter on Neon rows. As the preregistration set it, the Astra panel's Anthropic
vote comes from `claude-opus-5-5`, the same family as the Opus answers it labels; only Google is kept off its own
subject's rows.

| Judge | Items | Dropped | Kappa | Arm 0 kappa | Arm 2 kappa |
|---|---:|---:|---:|---:|---:|
| `gpt-6.2-astra` | 238 | 0 | 0.975 | 1.000 | 0.974 |
| `claude-opus-5-5` | 238 | 0 | 1.000 | 1.000 | 1.000 |

Both judges passed the pooled bar (kappa at least 0.6 on at least 100 items, at most 15% dropped) and the per-arm gate on
arm 0 and arm 2. The only disagreements were 3 Astra items (one each on arms 2, 3 and the arm 3 replicate) where Astra
failed an answer the panel passed. On arm 3, where Astra failed 1 of 26 items and the panel failed none, kappa reads 0.0
because one class is nearly empty; exploratory arms don't enter the gate.

## Validity gates

All passed: selftest, committed dataset, live transport, two-subject completeness (800 of 800 answers), matched-pair A/A
disagreement (1.9% pooled: 3 of 80 pairs on Opus, 0 of 80 on Neon; bar 15% per subject), judge reliability (0% of
answers can't-tell; worst pairwise contrast 20% can't-tell against a 25% bar; 2 pairwise judge errors, both on
exploratory Neon contrasts and counted in the report) and the judge check.

## Reproduce and inspect

- gbrain v0.60.817.0 at `f8162176083ae75e374a41d2c88c404dba0c584c`; the runner checked the installed build and recorded
  its package hash.
- Dataset `eval/benchmarks/session-start-memory/dataset.json`, sha256
  `7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5`.
- Preregistration and runner both at `2b5fe8fa8f4623e80401adbc4f3bc6fd0b211b1a` on `main`, attested on origin at launch.
- 2 subjects x 20 scenarios x 5 arms x 4 repeats = 800 answers. The interim look after repeats 1 and 2 read `CONTINUE`
  with no gate failed; repeats 3 and 4 then ran on top of it, and the judge check ran on the final report.
- One budget ledger outside the repository and one paid window covered all three phases. The run took about 97
  minutes on a 4-vCPU machine at the runner's default concurrency of 4: about 32 minutes each for the interim and final
  phases and 33 minutes for the judge check.

Recount both verdicts and summaries from the committed reports, with no keys and no network:

```sh
bun install --frozen-lockfile
bun test test/eval/session-start-memory-confirmation-results.test.ts
```

Rerunning the paid phases needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` and `OPENROUTER_API_KEY`, the
installed gbrain at the pin above, a budget ledger and an open run in it (`bun eval/runner/budget-ledger.ts init` and
`open`; see [docs/budget-ledger.md](../budget-ledger.md)), and a paid window. From the repository root, with your own
values for the placeholders:

```sh
PAID="--paid-window <unit> --window-cap-usd <cap> --budget-ledger <ledger> --budget-run-id <run id>"
bun eval/runner/session-start-memory.ts --mode confirmation --counted --phase interim --output <dir> $PAID
bun eval/runner/session-start-memory.ts --mode confirmation --counted --phase final --resume --output <dir> $PAID
bun eval/runner/session-start-memory.ts --mode judge-check --counted --from <dir> --output <judge dir> $PAID
```

The final phase runs only when `<dir>/interim-look.json` reads `CONTINUE`. A counted run also refuses unless the
preregistration is committed without local changes and its commit is on origin, and the receipt records the commit it
ran from.

## Files

- [final/summary.md](2026-12-07-session-start-memory-confirmation/final/summary.md): the final run's summary
  (`PENDING_JUDGE_CHECK` until the judge check ran). Its gate list shows `judge_check: PASS` although the check had not
  run yet (`status: not_run`); the runner fails that gate only on a failed check, and the call stays pending there.
- [final/records/report.json](2026-12-07-session-start-memory-confirmation/final/records/report.json): every answer, grade and pairwise
  verdict; [final/confirmation-verdict.json](2026-12-07-session-start-memory-confirmation/final/confirmation-verdict.json)
  and [final/interim-look.json](2026-12-07-session-start-memory-confirmation/final/interim-look.json).
- [judge-check/summary.md](2026-12-07-session-start-memory-confirmation/judge-check/summary.md) and
  [judge-check/confirmation-verdict.json](2026-12-07-session-start-memory-confirmation/judge-check/confirmation-verdict.json):
  the call with the judge check folded in; [judge-check/records/report.json](2026-12-07-session-start-memory-confirmation/judge-check/records/report.json)
  holds every panel label.
- `receipt-public.json` in each folder: hashes, attestation and token counts.
- The raw reports sit under `records/` so reviews read the verdicts rather than every answer. The final verdict and
  receipt carry the sha256 of `final/records/report.json` (`79c113b3…`). The judge-check verdict and receipt carry that
  same final-report hash, the report the panel checked; the panel labels in `judge-check/records/report.json` have
  sha256 `42b4f983ecde39376af308dcee1753e647809fb5abceb21cd55b75a807ccaae4`, which no receipt records.
- `final/interim-look.json` hashes the report as it stood after repeats 1 and 2. That report is not committed: the final
  report holds the same repeats plus 3 and 4.

A keyless test recomputes both verdicts and both summaries from the committed reports and checks the receipt hashes.

## Disclosures

gbrain is Garry Tan's own project.
