### Changed

- `nightly-reconcile` records a run as clean only when the result says it passed, lists no errors or findings of its own, and every gbrain row says it passed. An unknown row format, missing rows or a failure nothing explains is recorded as unknown, with the reason in the output. Before, a failed run could be recorded as clean.
- A night run with `--fake` is never evidence: it isn't queued, analyzed or counted. Before, one could be recorded as clean or withdraw a real finding.
- It reads each result once, by the bytes that were queued. A rewritten result is reported as a conflict, and a missing one stays queued until its entry expires.
- Every committed receipt has its own identity. Before, 25 of the 145 receipts it could see were refused as conflicts.
- Results are found at any depth, compressed nightly rows are read, and `not_scanned` lists what was skipped.
- Only a complete later result can withdraw a finding, a cause nobody measured is worded as a guess, and a result with an unknown audience is shown to nobody.
- A result that names no audience is for maintainers only. A published benchmark also reaches the leads, but only while its files are committed exactly as they are on disk. If a source is later narrowed, its findings are narrowed before anything is delivered or printed.
- A state file must end in `.json`.

### Fixed

- A second reconcile can no longer overwrite the state of one that runs for more than 10 minutes. It stops and changes nothing. A killed run frees its lock at once, and a checkout on the version before this one can share the queue safely.
- Tests no longer add entries to the checkout's own queue.

### Added

- `--take-over-queue` handles a queue copied from another machine, or one left behind by a renamed checkout. [eval/RUNBOOK.md](eval/RUNBOOK.md) shows how. The pipeline is still not ready to schedule.
