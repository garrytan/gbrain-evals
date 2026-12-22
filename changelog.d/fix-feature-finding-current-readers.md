### Fixed

- Four cases where a finding could reach the wrong reader are closed. `analyze` refuses a result that belongs to another scope or suite, a finding follows its own source's present audience whichever suite it came from, a file in another folder never adds a reader to a finding, and a waiting delivery of a withdrawn finding is not sent.
- `EVAL_FEATURE_FINDING_DISABLED=1` now also stops `analyze`, `nightly-reconcile` and `weekly-synthesis` before they read or write anything.
- `nightly-reconcile` counts and lists new and old results separately. New means that the run finished within the last 7 days and that no earlier run used the result. A result without a finishing time has an unknown age and is never new.
- A result counts as clean only when it gives its own counts and they agree with its different rows. A receipt without counts or a night that lists no suites is unknown, and `why` names the counts that disagree. [eval/RUNBOOK.md](eval/RUNBOOK.md) has the rules.
- Two results at the same relative path in different folders no longer take readers from each other when each names its own run. The adapter version is now 1.0.3, so `nightly-reconcile` checks results again that older code had recorded as clean.
