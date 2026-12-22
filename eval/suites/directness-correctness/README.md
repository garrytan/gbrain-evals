# Directness and Correctness Synthetic Benchmark

This suite regresses answer directness and factual correctness separately and jointly on a portable 100-question clean-room synthetic benchmark over a 147-document multi-source synthetic corpus (calendar, email, docs, chat, and notes). It runs offline and keyless against either a deterministic synthetic adapter, pre-recorded candidate answers, or a real local `gbrain` binary across fresh-install and upgrade release-check paths.

## What the benchmark measures

The built-in dataset ([dataset.json](dataset.json)) holds exactly 100 questions split evenly across five 20-question strata:

1. **`multi_source_synthesis` (DC-001 to DC-020):** Combines facts from 2 to 3 distinct sources without conflating sources or entities. Covers NR-01 actual attendance vs incidental mentions and calendar-day deduplication, NR-02 three-part evidence coverage disclosure, and split-population Simpson's-paradox denominator reporting (`9/10` individual meeting notes linked vs `10/90` org imports linked with `2` daily summaries excluded; rejects pooled `19%` / `19/100` coverage and rejects inferring individual meeting attendance from org membership).
2. **`citations` (DC-021 to DC-040):** Verifies exact `[slug @ YYYY-MM-DD]` source and date provenance. Rejects missing citations, fabricated out-of-corpus slugs, and wrong-date provenance (including NR-01 ingestion-time vs actual meeting-date checks, NR-05 profile-gap ranking, and NR-06 `new` top-N entrant labels vs fabricated overnight gains).
3. **`freshness` (DC-041 to DC-060):** Tests dated supersessions, valid-as-of cutoffs (excluding post-cutoff future drafts), NR-03 emerging recorded co-attendance positive and negative controls, NR-04 14-day attendance gap wording (`no shared meetings recorded in 14 days; other contact unknown`, rejecting `going cold` or `needs outreach`), and NR-06 intentionally retired ingestion partitions.
4. **`abstention` (DC-061 to DC-080):** Tests unconfirmed calendar invitees and email CC recipients vs verified attendees, ambiguous same-name identity collisions flagged for identity review rather than auto-merged, group-chat noise, zero-denominator insufficient-evidence reporting, deleted/future/undated record exclusions, NR-05 empty-queue abstention and suppressed/contact-import exclusions, NR-06 unchanged-snapshot suppression, and absent facts.
5. **`latency` (DC-081 to DC-100):** Enforces per-question and aggregate p50/p95 query latency budgets (while recording scorer evaluation overhead separately) under strict word, character, line, mention, and unsolicited-dump caps.

## Separate and joint scoring

[scorer.ts](scorer.ts) grades three independent gates and reports them separately alongside their joint pass rate so neither dimension can mask a regression in the other:

- **Correctness:** Factual accuracy, multi-source coverage and split-denominator separation, exact grounded citations, freshness/non-staleness, and abstention precision/recall.
- **Directness:** Answer-first lead window, word/character/line conciseness, zero throat-clearing filler, zero auto-mention or repeated-boilerplate bloat, and zero unsolicited raw dumps.
- **Latency:** Per-question budget compliance plus aggregate `p50_ms` and `p95_ms` checks computed via [slice-matrix.ts](../../runner/slice-matrix.ts) and optional baseline regression comparison via [lanes.ts](../../runner/lanes.ts).

Note on keyless `--mode release-check`: without a live LLM, the release-check adapter validates real `gbrain` retrieval coverage, supersession ranking, as-of cutoff filtering, latency, and deterministic rubric gating using an evidence-gated extractive composer. End-to-end LLM prose directness is graded by passing agent or LLM outputs via `--answers <path>`.

## Commands

Run the planted-bug self-test (proves the scorer catches bloated-but-correct answers, direct-but-stale answers, missing/fabricated/wrong-date citations, abstention guessing, single-source partial synthesis, latency breaches, Simpson's-paradox pooled denominators, NR-01 through NR-06 regressions, and private pack schema/redaction guards):

```bash
bun run eval:directness-correctness -- --selftest
# or directly:
bun eval/suites/directness-correctness/cli.ts --selftest
```

Verify or regenerate the committed synthetic dataset deterministically:

```bash
bun eval/suites/directness-correctness/build-dataset.ts --check
```

Run the offline synthetic benchmark or score pre-recorded candidate answers:

```bash
bun eval/suites/directness-correctness/cli.ts --mode synthetic --json-out eval/reports/dc-synthetic.json
bun eval/suites/directness-correctness/cli.ts --mode synthetic --answers /path/to/answers.jsonl --json-out eval/reports/dc-answers.json
```

Run the fresh-install and upgrade release checks against a local `gbrain` binary or checkout (keyless, isolated `GBRAIN_HOME`, zero network calls; pass optional `--work-dir <dir>` to stage scratch under `<dir>/dc-release-check-run` instead of a temp directory):

```bash
# Fresh install path
bun eval/suites/directness-correctness/cli.ts \
  --mode release-check \
  --gbrain-bin /path/to/gbrain \
  --install-path fresh \
  --json-out eval/reports/dc-fresh.json \
  --md-out eval/reports/dc-fresh.md

# Upgrade path (seeds base wave with --from-gbrain-bin, upgrades in place with --gbrain-bin, imports upgrade wave)
bun eval/suites/directness-correctness/cli.ts \
  --mode release-check \
  --from-gbrain-bin /path/to/previous-gbrain \
  --gbrain-bin /path/to/target-gbrain \
  --install-path upgrade \
  --baseline eval/reports/dc-fresh.json \
  --json-out eval/reports/dc-upgrade.json
```

## Private opt-in pack contract (`--pack <path>`)

Operators can evaluate a local private pack through the exact same fail-closed validator, scorer, and scorecard format without committing private data to git. Never store a `visibility: "private-opt-in"` file inside this repository; `bun run validate` recursively rejects any `.json` private pack (or invalid JSON file) on disk under `eval/suites/directness-correctness/`.

- **Schema:** [directness-correctness-pack.schema.json](../../schemas/directness-correctness-pack.schema.json) (`gbrain-evals/directness-correctness-pack/v1`).
- **Validate locally before running:**
  ```bash
  bun eval/suites/directness-correctness/cli.ts --validate-pack /local/path/private-pack.json
  ```
- **Run with PII-redacted summary output (`--redact-summary`):**
  ```bash
  # Score pre-recorded answers from a private agent/brain run with zero text leakage in output
  bun eval/suites/directness-correctness/cli.ts \
    --mode synthetic \
    --pack /local/path/private-pack.json \
    --answers /local/path/private-answers.jsonl \
    --redact-summary \
    --json-out /local/path/redacted-scorecard.json \
    --md-out /local/path/redacted-scorecard.md

  # Query an isolated snapshot copy of an existing local PGLite brain (never mutates live DB)
  bun eval/suites/directness-correctness/cli.ts \
    --mode release-check \
    --gbrain-bin /path/to/gbrain \
    --install-path existing \
    --existing-brain-home /local/path/gbrain-home \
    --pack /local/path/private-pack.json \
    --redact-summary \
    --json-out /local/path/redacted-scorecard.json
  ```

Clean-room synthetic example of a minimal private opt-in pack:

```json
{
  "schema": "gbrain-evals/directness-correctness-pack/v1",
  "pack_id": "example-private-pack",
  "version": "1.0.0",
  "visibility": "private-opt-in",
  "as_of_date": "2026-12-10",
  "brain_mode": "bundled-corpus",
  "latency_budgets": {
    "p50_ms": 400,
    "p95_ms": 1500,
    "per_question_default_ms": 2000
  },
  "corpus": [
    {
      "slug": "notes/example-01",
      "source": "notes",
      "type": "note",
      "title": "Example Synthetic Note",
      "date": "2026-12-08",
      "body": "Northwind staging region is us-west-2."
    }
  ],
  "questions": [
    {
      "id": "EX-001",
      "stratum": "citations",
      "tags": ["private-opt-in", "citations"],
      "question": "Which staging region does Northwind use?",
      "as_of_date": "2026-12-10",
      "required_sources": ["notes"],
      "expected_citations": [{ "slug": "notes/example-01", "source": "notes", "date": "2026-12-08", "require_date": true }],
      "expected_facts": ["us-west-2"],
      "forbidden_substrings": ["us-east-1"],
      "abstention_expected": false,
      "directness_spec": {
        "max_words": 25,
        "max_chars": 180,
        "answer_first_window_chars": 80,
        "must_lead_with_any_of": ["us-west-2"]
      },
      "latency_budget_ms": 1500,
      "gold_answer": "us-west-2 [notes/example-01 @ 2026-12-08].",
      "retrieval_queries": ["Example Synthetic Note Northwind staging"]
    }
  ]
}
```

## Separated keyword and title-prefix control (`--mode keyword-control`)

[keyword-control.ts](keyword-control.ts) provides a strictly separated, keyless clean-room synthetic control for `gbrain search --match keyword` candidate selection.

- **Separation lock:** Keyword/title-prefix candidate-selection control is strictly separated from the genuine 100-question Directness and Correctness answer evaluation and is never merged or averaged into it. Passing this control does NOT constitute a successful genuine answer evaluation.
- **Target surface:** `gbrain search --match keyword` (MCP stdio `gbrain serve --surface full --access read-only` plus CLI `--as` parity, using verified flags `--source-id`, `--source-ids`, `--types`, `--since`, `--until`, and `--min-trust`; singular `--type` is verified rejected).
- **4-axis evidence rubric:**
  1. **Candidate discovery:** 4 title-only target pages whose title-phrase tokens have zero occurrences in body or chunks, surrounded by title-matching decoys across isolation classes.
  2. **Truncation resistance:** 310 recurring-title pages (`Weekly Platform Sync`) with tiered body term frequency placing target documents past unconstrained ranks 67, 244, and 287.
  3. **Isolation:** 5-dimension filter binding (source, present and absent type including the `reconcileTypeFilter` absent-type drop regression, date range, `visibility: private` and `readable_by` ACLs, `min_trust`) plus content-sanity quarantined, soft-deleted, archived-source, and private facts-fence held records.
  4. **Answer correctness:** Unchanged [scorer.ts](scorer.ts) `scoreAnswer()` grades answer, date, section, and citation strictly from naturally retrieved candidates with an enforced zero-gold-injection choke point. The answer is the first line of page text in the top result: gbrain's own leading `[observed DATE]` line is skipped. Candidate recall and rank are reported strictly separately from final answer quality in both JSON and Markdown.

```bash
# Run the 7-check planted-bug keyword-control self-test
bun eval/suites/directness-correctness/cli.ts --mode keyword-control --selftest

# Baseline reporting mode (exits 0 when zero gold-injection and zero present-filter/visibility/held leaks hold)
bun eval/suites/directness-correctness/cli.ts \
  --mode keyword-control \
  --gbrain-bin /path/to/gbrain \
  --json-out eval/reports/dc-keyword-control.json \
  --md-out eval/reports/dc-keyword-control.md

# Strict release gate mode (requires 100% pass across all 4 axes, 0 leaks including absent-type, and all CLI parity checks)
bun eval/suites/directness-correctness/cli.ts \
  --mode keyword-control \
  --gbrain-bin /path/to/gbrain \
  --strict
```

## CI and nightly integration

- **CI validation:** [validate-data.ts](../../runner/validate-data.ts) checks dataset schema, 100-question stratified counts, pinned SHA-256 digest, clean-room hygiene, gold baseline pass, and absence of any `.json` private pack on disk under `eval/suites/directness-correctness/` on every `bun run validate`.
- **Regression lane:** Registered in [eval/lanes/registry.json](../../lanes/registry.json) as `directness-correctness-keyless` (`keyless_ci: true`).
- **Nightly keyless check:** Registered in [eval/runner/nightly/select-devset.ts](../../runner/nightly/select-devset.ts) and [eval/runner/nightly/run.ts](../../runner/nightly/run.ts) (`TIERS.nightly`) as `directness-correctness`, running `--selftest` and `--mode release-check --install-path fresh` against the nightly `gbrain` overlay under strict `keylessEnv` isolation.

## Changelog

### 2026-12-22: Keyword control skips gbrain's date line when it builds an answer (GST-6987)

Since 0.60.872.0 gbrain puts a line such as `[observed 2026-06-12]` first in each search result by default. The keyword control's answer builder copied that line instead of the fact below it, so all 11 answer checks failed on gbrain 0.60.879.0 while every search and leak check passed. `composeAnswerFromRetrievedHits` in [keyword-control.ts](keyword-control.ts) now skips that one line, only when it opens the result. The scorer, expected facts, questions and search checks are unchanged.

### 2026-12-18: Add separated clean-room synthetic keyword and title-prefix candidate-selection control (GST-6987)

Added [keyword-control.ts](keyword-control.ts) and `--mode keyword-control` (`--strict`, `--selftest`, `--stub`) in [cli.ts](cli.ts) to test `gbrain search --match keyword` across 4 axes (title-only zero-body-overlap candidate discovery, 310-page recurring-title truncation past ranks 67/244/287, 5-dimension plus held and absent-type isolation across MCP and CLI parity, and independent unchanged `scorer.ts` answer verification with zero gold injection) while remaining strictly separated from the genuine 100-question Directness and Correctness answer evaluation.

### 2026-12-15: Add portable 100-question Directness and Correctness benchmark and private opt-in pack contract

Added the 100-question clean-room synthetic benchmark covering multi-source synthesis, citations, freshness, abstention, latency, NR-01 through NR-06 behavioral checks, and split-population Simpson's-paradox denominators; added the separate-and-joint deterministic scorer, planted-bug `--selftest`, fail-closed `--pack` and `--redact-summary` contract, fresh and upgrade `--mode release-check` CLI, and keyless CI and nightly wiring.
