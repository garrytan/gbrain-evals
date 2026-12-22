### Added

- `bun eval/runner/feature-finding/cli.ts nightly-reconcile` looks for product findings in the finished results of its own checkout, under `eval/reports/` and `docs/benchmarks/`. It is for maintainers only, has no options and changes no result. It is not ready to schedule, and no finding has been confirmed. [eval/RUNBOOK.md](eval/RUNBOOK.md) has the rules.
- It does not decide who may read a result. An audience label, a link or a result that can't be parsed stops the whole run, which then saves nothing and says only how many such files there are. A person at a terminal on that machine also sees their paths.
- A result counts as clean only when it says it passed and its own counts agree with its different rows. Anything else without a finding is unknown, and `why` says what was missing.
- New and old results are listed separately. New means that the run finished within the last 7 days and that no earlier run used the result.
- `EVAL_FEATURE_FINDING_DISABLED=1` turns it off.

### Removed

- The first version of feature finding, which was merged but never released: the queue every runner wrote its results to, the commands `analyze`, `weekly-synthesis` and `inventory`, delivery to anyone but maintainers, and the options for another folder, state file or queue. A queue file it left is never read, changed or deleted. A state file it left is never read, and stops the run until someone moves or deletes it.
