### Removed

- The feature-finding queue is gone. No runner queues its results any more, and `nightly-reconcile` and `analyze` read finished results straight from disk. `--queue-file`, `--take-over-queue` and `EVAL_FEATURE_FINDING_QUEUE_DIR` no longer exist. A queue file from an earlier version is never read, changed or deleted, and the first `nightly-reconcile` says once that it is there. A result that is deleted, moved or changed before the first run that would have read it is no longer noticed.
- The feature-finding commands no longer have `--scope`, which nothing used.

### Fixed

- Four cases where a finding could reach the wrong reader are closed. `analyze` refuses a result while the saved state holds something of another scope or suite, a finding follows its own source's present audience whichever suite it came from, a file in another folder never adds a reader to a finding, and a waiting delivery of a withdrawn finding is not sent.
- A result that maintainers may not read, or that can't say who may, is only counted. `nightly-reconcile` and `analyze` don't use it and say nothing else about it, also when it is damaged, fake or unfinished. Both exit 1.
- `analyze` and `nightly-reconcile` stop before they open a result while the saved state holds anything of another scope or suite. They exit 1 and change nothing, and `nightly-reconcile` names the state file.
- `EVAL_FEATURE_FINDING_DISABLED=1` now stops `analyze`, `nightly-reconcile` and `weekly-synthesis` before they read or write anything.
- `nightly-reconcile` counts and lists new and old results separately. New means that the run finished within the last 7 days and that no earlier run used the result. A result without a finishing time has an unknown age and is never new.
- A result counts as clean only when it gives its own counts and they agree with its different rows. A receipt without counts or a night that lists no suites is unknown, and `why` names the counts that disagree. [eval/RUNBOOK.md](eval/RUNBOOK.md) has the rules.
- Two results at the same relative path in different folders no longer take readers from each other when each names its own run. The adapter version is now 1.0.3, so `nightly-reconcile` checks results again that older code had recorded as clean.
- The strictest label among all files of a result counts, and linked result files are not read. Whether a result is published is asked again on every run.
- An option that a command doesn't know, or can't read, stops it before it reads or writes anything.
