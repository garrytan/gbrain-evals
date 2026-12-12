### Changed
- **past-chat-actions pre-pilot analysis refinements and live Stage-0 driver (GST-6545):**
  - Tightened offline regrade artifact validation (`stage0.ts`) to fail closed on missing or malformed `end_state` and `call_log` entries while preserving explicit empty `call_log: []`.
  - Updated the no-memory pilot gate (`resizing.ts`) to enforce exact 24 shared tasks per reader, 6 shared tasks per task kind, and a 4-pass per-reader ceiling.
  - Replaced greedy required-change matching in `grader.ts` with exact order-independent maximum bipartite matching and reconciled successful task-service write calls in `callLog` to catch cancelled or reverted intermediate writes.
  - Tightened `leak-check.ts` so catalog/contact allowlists apply only to shallow neutral leaf values (blocking nested attribute objects and compound banned sub-keys), rejected empty `requiredChanges`, validated `containsFact` references, and included finite numeric schema values.
  - Upgraded confined `files` grep (`path-confinement.ts`) to run ripgrep (`rg`) over pre-verified confined Markdown files inside `chats/` for exact baseline parity.
  - Added deterministic task services (`task-services.ts`), a leak-checked 3-world / 150-conversation / 12-task Stage-0 smoke slice (`stage0-worlds.ts`), and the live `--stage0` driver (`live-driver.ts`, wired into `cli.ts`) reusing `eval/runner/cat40/loop.ts`, `McpClient`, `MeteringProxy`, and `BudgetRun` with 1-call provider preflights and automatic offline regrade parity verification.
