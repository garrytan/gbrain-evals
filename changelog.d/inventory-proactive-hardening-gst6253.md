### Harden `inventory-proactive` runner and Anthropic usage presence (GST-6253)

- Bind the granted paid-window cap into `startPaidRun` (`programCapMaxUsd`) in both Stage-0 and counted `inventory-proactive` runs so `BudgetRun.reserve` enforces it in-transaction.
- Scrub `(HTTP 402)`, `answered HTTP NNN`, and `Body:` payloads in `scrubAttemptError` and `workerErrors` before writing private scratch logs and receipts.
- Fail closed when `budgetSummary.charged_reservations` is omitted in `buildCountedConfirmationReceipt`; require non-empty `provider_metadata.attempt_count`, 1 session per required arm, 3 distinct non-infrastructure-stop turns per session, and matching `execution.source_tree` in `verifyPilotReceiptForCounted`.
- Refuse re-redacting already-redacted public receipts in `buildPublicCountedReceipt` / `writePublicCountedReceipt` (and `buildPublicStage0Receipt`), and pass `execution` and `accounting` through `stripPublicSpendKeys`.
- Preserve raw Anthropic `input_tokens` field presence (`input_tokens_present`) on `LoopStepRecord.usage` in [eval/runner/cat40/loop.ts](eval/runner/cat40/loop.ts) before `normalizeUsage` defaults absent fields to `0`, and fail closed on `input_tokens_present === false` in `isMissingBillingUsage`.
- Clarify the Step 2 ledger setup note in [docs/benchmarks/2026-12-10-inventory-proactive-v060833.md](docs/benchmarks/2026-12-10-inventory-proactive-v060833.md) without changing any published numbers or committed receipts.
