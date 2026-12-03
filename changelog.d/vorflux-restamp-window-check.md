**An engine edge check for the embedding restamp on a large Postgres brain.**

### Added

- `restamp-large-brain` in `eval/runner/engine-edge-checks.ts` seeds 200,000 filler pages and four pages whose chunks already hold a current-model vector but whose page has no signature, then runs gbrain's embedding restamp up to eight times under a 60 ms statement timeout on a one-connection Postgres pool. It passes when all four pages are stamped. When they are not, it runs one restamp with no timeout to show the pages were ready, so the failure is the scan and not the fixture. It runs on Postgres only and reports `engine_not_supported_by_runner` on other engines. The seed takes about 15 seconds.
