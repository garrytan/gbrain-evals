**Two free checks now catch a regression in gbrain's extraction review queue privacy and in when an old job stops counting as current.**

### Added

- `eval/runner/fix-contract-checks.ts`: two keyless behavior checks that run on PGLite, Postgres or Rust (`GBRAIN_EVAL_ENGINE`). `extraction-pending-reader-policy` checks that the extraction review queue shows a remote member only the pending pages it may read, with a matching count, and that an empty source list reads nothing (gbrain #11233). `slot-close-at-unslotted-transition` checks that a reported job change with no stored slot still ends the earlier employer, and that a private one does not end it for a remote reader (gbrain #11084). Both fail on the parent commit of their fix and pass on gbrain master `fed2c62b85`; on Rust both report `engine_not_supported_by_runner`, never a pass. No model or embedding call is made.
