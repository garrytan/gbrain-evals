### Fixed

- A process killed while writing to the feature-finding queue no longer takes the next result with it. The next entry starts on its own line, and `nightly-reconcile` reports the damaged line once and moves it to `damaged-queue.jsonl` instead of failing on every later run.
- The queue hook skips a queue path that is a link, pipe or directory. A link could change a receipt and a pipe could hang a run.
- `inventory` prints to stdout. Its `--out` option, which could overwrite a receipt, is gone.
- `nightly-reconcile` leaves an entry queued when another checkout wrote it, or when it sits in a shared queue folder and does not say who wrote it. It does not yet handle a queue copied from another machine.
- `--state-file` refuses the queue's own file names.
- The queue's duplicate check includes scope, and `nightly-reconcile` reads the folder set by `EVAL_FEATURE_FINDING_QUEUE_DIR`, the same one the hook writes. Tests no longer write to that folder.

### Added

- [eval/RUNBOOK.md](eval/RUNBOOK.md) says what the hook writes, how to turn it off and how to run the four commands. The pipeline is still not ready to schedule.
