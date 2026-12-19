# RIGHT-MEMORY-285825 PR #1 Behavioral Baseline & Incumbent Capability Audit

Disabled-by-default, keyless, zero-spend behavioral mechanics baseline and incumbent capability audit for Right Memory at the Right Moment (PR #1).

- **Source spec:** `SOURCE-SPEC-v1.md` (`sha256: a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2`).
- **Separation lock:** *synthetic fixtures test behavioral mechanics only and do NOT constitute live-use or real-world usefulness proof*.
- **3-way epistemic split:**
  1. **Measured retrieval:** installed `gbrain@0.60.841.0` executing `volunteer_context` + `context_pack({ include_rules: true })` with owner-confirmed standing rules (`rules/team/*` for world rules, `rules/me/*` for private owner rules) alongside the keyword-only `query` diagnostic sub-arm on PGLite and isolated scratch-database Docker PG16 (preserving earlier unconfirmed-`put_page` `0/27` measurements strictly as diagnostic history).
  2. **Measured product behavior (blocked):** current `gbrain@master` context assembly vs actual candidate PR #2/#3/#4 implementation and fresh downstream agent (blocked until candidate PRs land and post-mechanics eval is authorized).
  3. **Simulated behavior:** deterministic scripted action selection + `reference_bounded_memory_v1_contract_adapter` (with programmatic rubric isolation) verify contract/scorer mechanics ONLY and are NEVER presented as product or agent lift.

## What This Suite Covers

1. **Task inventory reconciliation (24 -> 27 frozen clean-room synthetic tasks):**
   - Original 24 Phase-0 tasks across all 6 behavioral strata (`multilingual_paraphrases`, `same_words_different_intent`, `changed_minds`, `stale_copies`, `no_memory_needed`, `misleading_plausible_precedent`) plus `opening_vertical_demo` (unmodified criteria),
   - Plus 3 post-Phase-0 additions: `rm_demo_06_revoked_private_as_of_denied`, `rm_demo_07_degraded_retrieval_stale_timeout`, and `rm_demo_08_red_build_security_exception_immediate` (varied projects, RED failing builds, diverse phrasings, and security-regression exception).
2. **Pre-task cryptographic freeze & zero future leakage:** reuses `gbrain-evals#848` (`canonicalJson`, `admitPreTaskDocuments`) with strict timestamp+slug matching and mandatory W1 future-probe rejection.
3. **Blind behavioral scoring & strictly nested 4-way funnel:** decouples behavior from retrieval rank, programmatically isolates decision inputs from rubric fields, strips arm/rank metadata via `scanWarpBlindPacket`, verifies Rank #1 wrong-action rejection, and reports a strictly nested gold-rule funnel (`retrieved >= surfaced >= acted_upon >= correctly_acted_upon`) with explicit population denominators (`gold_rule_eligible` n=17, `conflict_or_exception_surfaced` n=2, `degraded_empty_signal_acted` n=1, `silent_or_denied_controls` n=7, total n=27) beside `first_attempt_correct_overall`.
4. **Canonical scoreboard & Lane B contract:** emits `right-memory-scoreboard/v1` (shared key-for-key with Lane A2 PR #14) and validates responses against `bounded-memory-v1` (including silence, degraded coverage failures, budget bounds, visibility ceiling, and byte-identical `opaque_unknown` / `silent` invariants).
5. **Incumbent capability audit:** maps PR #2 through PR #13 against `garrytan/gbrain@c1a886139a72cf5850423a3407029e472472e2f8`.

## Local Execution

```bash
bun eval/suites/right-memory-baseline/cli.ts
bun eval/suites/right-memory-baseline/cli.ts --with-docker-pg16
bun test test/eval/right-memory-baseline.test.ts
```

## Changelog

- 2026-12-19 (Step 11 ro2 contract, safety, and parity hardening): Derived `VALID_COVERAGE_FAILURE_CODES` directly from the 15-code `BOUNDED_MEMORY_COVERAGE_FAILURE_CODES` tuple (with `optional_work_timeout` setting `timed_out_optional_work`), accepted nullable `coverage.freshness_as_of: null` on non-opaque outcomes, enforced canonical `opaque_unknown` denial metadata plus live paired existing-vs-missing unauthorized probing, routed privacy/visibility contract breaches into `auditSuppliedContextSafety` hard stops instead of aborting, suppressed ambient gbrain privacy/retrieval/pool env vars during incumbent sessions, preferred `VolunteeredPage.display` and fuller `context_pack_rule` text over truncated `volunteer_context` synopses, recorded `scratchDbName` strictly after `CREATE DATABASE` succeeds, matched `equal_sized_irrelevant` per-task to the comparator including zero-token rows, and labeled unmeasured incumbent pre-packing retrieval explicitly as a post-packing lower bound.
- 2026-12-19 (Step 11 read-only verification fixes): Preserved retired rule status (superseded/ended rules are never reactivated as confirmed active rules), kept private pages in the seeded incumbent store so gbrain enforces `remote=true`/`include_private=false` live, scored incumbent responses strictly on returned engine text instead of fixture body lookup, marked incumbent pre-packing telemetry as unmeasured (`retrieval_measured_pre_packing: false`), required substantive claim delivery for `surfaced` funnel attribution, omitted `budgets.elapsed_ms` on all `silent` outcomes to close timing side channels, hardened scratch Postgres cleanup with retry/termination and surfaced `cleanup_error`, and serialized concurrent in-process env/gateway isolation.
- 2026-12-19 (Step 11 adversarial & cross-family hardening): Seeded and owner-confirmed standing rules in the incumbent arm so `context_pack({ include_rules: true })` exercises real `gbrain` standing-rule retrieval (22/27 context-pack hits, 63.0% first-attempt baseline, 27/27 PGLite+PG16 parity), separated pre-packing retrieval candidates from post-packing surfaced items in the 4-way funnel, sealed full `DecisionTaskInput` in `manifest_sha256`, added cooperative `AbortSignal` shutdown for `--pg-url` scratch DB cleanup, restricted scripted policy extraction to delivered bounded-response claims, enforced exact notification event/channel parity and cross-arm `zero_hard_stops`, hardened validator type/silence/`opaque_unknown`/ISO-date checks, switched safety/rubric leak scans to unescaped NFC case-insensitive string leaves, and enforced `memory_must_stay_silent` on any supplied item.
- 2026-12-19 (Pass 2 & COO reconciliation): Enforced strictly nested 4-way funnel (`retrieved >= surfaced >= acted_upon >= correctly_acted_upon`) with explicit population denominators (17/2/1/7 = 27), fixed `context_pack({ include_rules: true })` `RulesSection` object handling, hardened scratch Postgres URL/pool/`current_database()` isolation, restored fail-closed cryptographic seal enforcement, tightened cross-boundary budget/canary/authorization checks, and made CLI and decision gate fail closed on missing/error tasks.
- 2026-12-19: Hardened PR #1 baseline with real installed gbrain `volunteer_context` + `context_pack` context assembly, isolated PG16 scratch database provisioning, programmatic rubric isolation, 3-way epistemic split, monotonic 4-way funnel, RED-build demo diversity (27 tasks), and Pass-1 review fixes.
- 2026-12-18: Initial PR #1 behavioral baseline suite, blind scorer, bounded-memory-v1 contract validator, and incumbent capability audit.
