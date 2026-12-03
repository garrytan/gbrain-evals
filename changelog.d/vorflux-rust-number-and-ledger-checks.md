**Two keyless Rust swap checks: exact JSON numbers in the shadow seed, and a lost shadow ledger write.**

### Added

- `exact-json-numbers` in `eval/runner/rust-swap-checks.ts` writes the frontmatter numbers 1.50, 1e2 and a 20-digit integer with SQL into PGLite and into a throwaway Postgres brain, seeds the Rust shadow store from that Postgres brain, and compares the Rust export byte count and purge needle scan with Postgres. It fails when the Rust store prints other digits than Postgres stored. A build whose Rust engine lacks the export read reports `engine_not_supported_by_runner`, not a pass.
- `ledger-append-fault` turns on the shadow at sample rate 1 on a throwaway Postgres brain, makes the day's ledger file unwritable for three compared reads, and fails unless a fault is recorded and swap readiness criterion 9 stops passing. It runs gbrain's own readiness evaluator on the brain's status document.
- Unit tests for the number comparison and the ledger and fault file counters in `test/eval/rust-swap-checks.test.ts`.
