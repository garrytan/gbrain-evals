# Preregistration: Counted LoCoMo10 Step A and 12k Balanced-Budget Refresh on gbrain v0.60.835.0

Registered 2026-12-11. Tracking issues: GST-6299 (parent), GST-6300 (PR 1), GST-6125, GST-6139. Registry: [preregistrations.d/locomo10-step-a-v060835.json](preregistrations.d/locomo10-step-a-v060835.json).

The prior counted LoCoMo10 refresh on `gbrain v0.60.829.0` ([2026-12-09-locomo10-date-repack-v060829.md](2026-12-09-locomo10-date-repack-v060829.md)) left multi-hop as the main gap versus `whole-conversation-paste` while packing reader evidence at a ~5.4k raw-token effective cap (8,000 max-reader calibrated tokens). `gbrain v0.60.835.0` ships Step A query-time multi-hop retrieval improvements (`garrytan/gbrain#11422`) and temporal chunk headers with query date boost (`garrytan/gbrain#11414`), and an uncounted DEV audit (`GBRA-1311`, `B0`) indicated that delivering gbrain's production `balanced` 12,000-token context budget recovers substantial multi-hop recall without changing chunking. This refresh measures both levers cleanly on the 200-question LoCoMo10 benchmark.

## Question and Decision

What overall accuracy, multi-hop and per-category breakdown, paired deltas, delivered reader token distributions, and cost per correct answer does `gbrain v0.60.835.0` achieve on the 200-question `--date-repack` LoCoMo10 benchmark at both the continuity ~5k wrapper budget (`gbrain_5k`) and production `balanced` 12k budget (`gbrain_12k`) against same-run `whole-conversation-paste`?

- **Causal attribution scope (explicit boundary):** This design has no date-off control arm, so it makes no causal "dates closed the gap" claim. It isolates only three comparisons: (1) the `v0.60.829.0 -> v0.60.835.0` Step A delta at matched `gbrain_5k` continuity budget, (2) the `gbrain_5k -> gbrain_12k` production `balanced` reader-budget delta (`B0`) on `v0.60.835.0`, and (3) `gbrain_5k` and `gbrain_12k` each paired against same-run `whole-conversation-paste`.
- **Complete coverage, provenance, and passing R138 panel (whether `gbrain` wins, ties, or trails paste):** Publish `docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md` and update README Row 6 with the counted `v0.60.835.0` scoreboard (leading with `claude-opus-5-5` and `particle-1` side by side with cost per correct answer, plus `gemini-4-neon`), reporting both `gbrain_5k` and `gbrain_12k` versus `whole-conversation-paste`, exact per-category and multi-hop splits, 10-cluster paired deltas (95% CI, exact sign-flip `p`, exact McNemar `p`), separate safety-filter counts, delivered reader token distributions (mean/median/p95 + configured caps), and whether Step A plus 12k closes the multi-hop gap or motivates follow-up retrieval work.
- **Incomplete coverage, retrieval-fidelity failure, missing Particle provenance, or failed R138 panel** (`kappa < 0.6`, fewer than 100 decided items, `>15%` `cant_tell` drop rate, or `>1%` per-voter failure): Hold judged numbers unpublished, keep prior README Row 6 unchanged, and repair the defect by dated amendment before publishing.

## Build, Corpus, and Arms

- **Build under test (frozen):** `gbrain v0.60.835.0` (`02007baa33ad2ed542b5d56674c1aa21410ab1ed`, `package_sha256` `7826efbb16a737f4fe6aae8b7c62da8a6bfa5a49d526c4e394817e6fd92f1cff`), verified at launch and held constant across preflight, pilots, and all counted stages.
- **Corpus & sample:** LoCoMo10 (`locomo10.json`, SHA-256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, 10 conversations, frozen 200 stratified questions under seed `q1-locomo`, `>=40` adversarial), identical to the `v0.60.829.0` Row 6 selection.
- **Arms (single ingest and single `hybridSearch` retrieval per question on `v0.60.835.0`, zero redundant re-ingests):**
  - `gbrain_5k`: continuity arm matching `v0.60.829.0` (`GbrainShootoutSystem` with `dateRepack: true`, `openai:text-embedding-3-large`, `voyage:rerank-3-lite`, `fixed-evidence` `limit = 40`, `packContext('native', ...)` capped at 8,000 `max-reader-calibrated` tokens, delivering ~5.4k raw tokens to isolate Step A `#11422` + `#11414`).
  - `gbrain_12k`: same `v0.60.835.0` retrieval packed at gbrain's production `balanced` 12,000-token reader budget (`packContext('native', ...)` capped at 12,000 `chars-per-4-approx` tokens, matching gbrain `balanced` `tokenBudget: 12000`, isolating `B0`).
  - `whole-conversation-paste` (`paste`): same-run `FullContextSystem` with `packContext('rehydrated', ...)` over all sessions in numeric event-time order with zero budget cap.
- **Delivered reader token logging:** Receipts record per-question delivered context and prompt tokens (approx + per-reader local + provider-billed input) and arm-level mean, median, p95, min, max, configured budget cap, and budget unit across all three arms.

## Models, Judging, Pilots, and Pre-paid Gates

- **Models under test:** `anthropic:claude-opus-5-5`, `gemini:gemini-4-neon`, and `particle:particle-1` only (zero Sonnet/Haiku, zero suspended models). First table pairs `claude-opus-5-5` and `particle-1` with cost per correct answer.
- **Primary cross-family judge:** `openai:gpt-6.2-astra` (`effort: "low"`, `max_tokens: 2048`, LoCoMo instrument) grades all three readers (non-Anthropic, non-Google, non-Particle). Every judgment row persists `answer_sha256` and verifies it before reuse, panel export, or analysis.
- **R138 blind 3-family agreement panel:** 120 stratified draws under fixed seed `20261211` (40 per arm across `gbrain_5k`, `gbrain_12k`, and `whole-conversation-paste`, all three readers, and both verdicts) excluding OpenAI (judge family) and Google (zero Google voters on `gemini-4-neon` rows), seating `anthropic:claude-opus-5-5`, `xai:grok-4.7`, and `meta:muse-spark-1.3` (weight 1.0 per provider family). Requires `>=100` decided items, `kappa >= 0.6`, `<=15%` `cant_tell` drop rate, `<=1%` per-voter failure rate, and per-arm FP/FN reporting; disclosed as `checked by a model panel, not people`.
- **Pre-paid gates & interim look:** Before counted spend, pass the fail-closed keyless planted-bug selftest, one-call live API key preflight for Anthropic, Gemini, and OpenAI plus non-empty key checks for Particle and Voyage (verified live during the 10-question pilot) with SQLite `preflight_run_id` ledger binding, fresh empty `--out` check, 10-question distinct preregistered-ID pilot (`<=10%` per arm across all three arms verifying 0 deferred embeddings, 100% reranking, clean answers, and digest-verified judgments), and Particle `req.sent` plus `resp.meta.weight_version` persistence on all Particle reader rows. No interim stopping look is planned (`under-500` paid tier; fixed 200-Q design).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

## Amendments

### Amendment 1 (written 2026-12-11 after run; code change landed pre-paid in Commit 1 `0a6422c2b`)

Before any paid call, live Particle API responses for `particle-ai/particle-1` were known to omit a `weight_version` field, and pre-paid Commit 1 (`0a6422c2b`) updated `hasParticleResponseMetaProvenance` from requiring a non-empty string to requiring explicit `response_meta.weight_version` key persistence (string or `null`) alongside `req.sent` (`output_limit`, `effort_effective`). The subsequent pilot (`30/30` rows) and counted run (`600/600` rows) confirmed explicit `null` on every Particle row. Because this written amendment was recorded after the counted run and no backend weight version was exposed, cross-run `particle-1` comparisons are anchored to the same-run paste stability control and this change is disclosed as a preregistration deviation in the results report.
