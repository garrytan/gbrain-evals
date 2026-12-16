### Fixed

- Fixed `bun eval/runner/scoreboard.ts check --sums <SHA256SUMS>` (`eval/runner/scoreboard.ts`), which always compared the file against the Q1 `publication.json` and so reported `RECEIPT_INVALID` for any other publication. The command now accepts `--publication <publication.json>` and checks against that file; without the flag it behaves as before. A new test in `test/eval/scoreboard.test.ts` covers the named-publication pass, the Q1-pin failure and a stale-table failure.
