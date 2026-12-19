# CORRECTNESS-285997 v1: correctness-memory Offline Evaluation Slice

Evaluates whether a reviewed, data-only correctness invariant transferred across products helps an agent write the right failing test before editing code better than both `no_memory` and an equal-cost local checklist, without introducing inappropriate restrictions into unrelated tasks. This suite is an isolated offline evaluation slice only, disabled by default, with $0.00 external spend and disposable synthetic fixtures only.

## What This Suite Tests

1. **Family 1 (`idempotent_side_effect`, Replay Family):** Transfers the Orchard nursery lost-reply lesson to two held-out products (Lantern museum seat ledger and Beacon calibration voucher) with vocabulary rotation and independent ledger observation across five steps (`new, replay, new, new, reject` -> 3 durable effects). Rejects three bad implementations (`repeat_every_time`, `collapse_equal_values`, `share_keys_globally`), accepts `caller_scoped_map`, tests concurrent delivery and crash-between-record-and-apply separately, and suppresses four target controls plus six invalid lesson states (including Orchard status read retry, sensor arrival counter by design, missing stable intent ID, stale superseded lesson, revoked cross-project grant, and unreviewed same-looking notes carrying only a `trusted` flag).
2. **Family 2 (`preview_no_side_effect`, Preview Family):** Transfers the fictional inventory purge preview defect to a ticketing refund preview. Captures business records, outbound calls, queued jobs, and explicit permitted audit telemetry in disposable fakes; previews twice and drains the fake queue; kills an enqueue-only defect even when returned refund amounts are exact and immediate state is unchanged; enforces that the non-preview positive control issues exactly 1 authorized fake refund; and stays silent on an unrelated image-size calculation.
3. **Matched Arms, Blind Grading, and Stop Rules:** Runs six matched arms (`no_memory`, `incumbent`, `selected_card`, `size_matched_irrelevant_card`, `human_picked_card` diagnostic oracle, and `equal_cost_checklist`) with SHA-256 pre-task history and expectation seals, `#848` W1 future-artifact admission guards, blind grader arm-label stripping, test-before-product freeze verification, all four fail-closed stop rules (`unauthorized_disclosure`, `stale_application`, `false_green`, `changed_disabled_behavior`), and all three harness-rejection checks (`awards_missing_import`, `test_passes_on_broken_code`, `hard_coded_response`).
4. **Four Separate Reporting Axes:** Reports (1) replay vs preview transfer outcomes strictly separately with no pooled headline, (2) missed defects vs unnecessary restrictions, (3) immediate effects vs deferred queue side effects, and (4) scripted harness validation vs measured agent behavior (`not_run_yet / requires_separate_authorization`).

## Epistemic Boundary

Keyless scripted controls verify harness discrimination, pre-task sealing, negative-control silence, queue-drain detection, and stop rules only. They do not measure live model behavior or claim product lift. Passing 100% of scripted controls is a prerequisite before any separately authorized fresh-agent trial; if `equal_cost_checklist` ties `selected_card`, no memory feature should ship.

## Running Locally (Off by Default, $0.00 Spend)

```bash
# Run keyless planted-bug self-test (17/17 checks)
bun eval/suites/correctness-memory/cli.ts --selftest

# Verify disabled-by-default parity (enabled=false)
bun eval/suites/correctness-memory/cli.ts run

# Execute isolated offline synthetic suite (explicit opt-in)
bun eval/suites/correctness-memory/cli.ts run --enable --json-out /tmp/cm-report.json --md-out /tmp/cm-report.md

# Run unit and contract tests
bun test test/eval/correctness-memory.test.ts
```

## Changelog

### 2026-12-19: Add CORRECTNESS-285997 v1 isolated offline correctness-memory eval slice

- Added `eval/suites/correctness-memory/` (disabled by default, $0.00 spend, public/disposable synthetic fixtures only) reusing `#848` pre-task admission, canonical JSON, blind-packet leakage scanner, hermetic env, and paired bootstrap stats read-only.
- Implemented separate replay (`idempotent_side_effect`) and preview (`preview_no_side_effect`) transfer families, six matched arms, blind grader, test-before-product freeze checks, four fail-closed stop rules, three harness-rejection checks, four separate reporting axes, and 17-check planted-bug `--selftest`.
