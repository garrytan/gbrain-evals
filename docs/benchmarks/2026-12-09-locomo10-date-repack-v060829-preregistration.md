# Preregistration: Counted LoCoMo10 `--date-repack` Refresh on gbrain v0.60.829.0

Registered 2026-12-09. Tracking issues: GST-6062 (parent), GST-6063 (PR 1). Registry: [preregistrations.d/locomo10-date-repack-v060829.json](preregistrations.d/locomo10-date-repack-v060829.json).

An uncounted Stage-0 check confirmed that `--date-repack` restores content-derived date and title headers on retrieved sessions and moves temporal recall substantially without regressing non-temporal questions, justifying a full counted refresh of README Row 6 on current pinned `gbrain v0.60.829.0`.

## Question and Decision

What accuracy, per-category breakdown (including temporal recall), paired delta vs `whole-conversation-paste`, and cost per correct answer does `gbrain v0.60.829.0` achieve on the 200-question LoCoMo10 window-sized chat benchmark once the shootout adapter preserves session titles and content-derived effective dates (`dateRepack: true`)?

- **Complete coverage & passing R138 panel (whether `gbrain` wins, ties, or trails paste):** Replace README Row 6 with the counted `v0.60.829.0` `--date-repack` scoreboard (showing `claude-opus-5-5` and `particle-1` side by side with cost per correct answer, plus `gemini-4-neon`), reporting exact overall accuracy, temporal and per-category breakdown, conversation-clustered paired delta vs `whole-conversation-paste` (95% CI, exact 10-cluster sign-flip `p`, exact McNemar `p`), separate safety-filter counts, and reader plus end-to-end cost per correct answer. Archive the prior `v0.60.806.0` Row 6 entry with a plain one-line note explaining that the earlier adapter dropped date and title headers.
- **Incomplete coverage, retrieval-fidelity failure, or failed R138 panel** (`kappa < 0.6`, fewer than 100 decided items, `>15%` `cant_tell` drop rate, or `>1%` per-voter failure): Hold judged numbers unpublished, keep prior README Row 6 unchanged, and repair the defect by dated amendment before publishing.

## Build, Corpus, and Arms

- **Build under test (frozen):** `gbrain v0.60.829.0` (`165907e964c651b8693c64ce50a370f2cc0b7d4b`, `package_sha256` `e37b024c67a1481ed55f6fc77030cf72cdcf7c960fc433d83d92a43ea64fc4ed`), verified by overlay commit tree or installed package hash at launch and held constant across every pilot and counted stage.
- **Corpus & sample:** LoCoMo10 (`locomo10.json`, SHA-256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, 10 conversations, 200 stratified questions under seed `q1-locomo`, `>=40` adversarial) — identical to the 2026-12-05 Row 6 protocol so results compare directly.
- **Arms:**
  - `gbrain-v060829-date-repack`: `GbrainShootoutSystem` with `dateRepack: true`, `openai:text-embedding-3-large` embeddings, `voyage:rerank-3-lite` reranking, `fixed-evidence` (`limit = 40`), and `packContext('native', ...)` capped at 8,000 tokens.
  - `whole-conversation-paste`: `FullContextSystem` with `packContext('rehydrated', ...)` over all sessions in numeric event-time order with zero budget cap.

## Models, Judging, Pilots, and Pre-flight Gates

- **Models under test:** `anthropic:claude-opus-5-5`, `gemini:gemini-4-neon`, and `particle:particle-1` only (dropping `gpt-6.2-sol` per 2026-12-06 roster policy; zero Sonnet/Haiku; zero suspended models). First table pairs `claude-opus-5-5` and `particle-1` with cost per correct answer.
- **Primary cross-family judge:** `openai:gpt-6.2-astra` (`effort: "low"`, `max_tokens: 2048`, LoCoMo instrument) grades all three readers — zero same-family judging for Opus, Neon, or `particle-1`.
- **R138 blind 3-family panel:** 120 stratified draws under fixed seed `20261209` (60 per arm across all three readers and both judge verdicts) excluding OpenAI (judge's family) and Google (keeping Google voters off `gemini-4-neon` rows), seating `anthropic:claude-opus-5-5` (direct API), `xai:grok-4.7`, and `meta:muse-spark-1.3` (blind shuffled chunks, weight 1.0 per provider family). Requires `>=100` decided items, `kappa >= 0.6`, `<=15%` `cant_tell` drop rate, `<=1%` per-voter failure rate, and per-arm FP/FN error reporting; labeled `checked by a model panel, not people`.
- **Pre-flight, pilots & interim look:** Before counted spend, pass the fail-closed keyless planted-bug selftest, one-call live API key preflight, fresh empty `--out` directory check, and a 10-question (`<=10%` per arm) stratified pilot verifying zero deferred embeddings, 100% reranking, clean answering, and clean judge parsing. No interim stopping look is planned (`under-500` paid tier; fixed 200-Q design).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

## Amendments

None yet.
