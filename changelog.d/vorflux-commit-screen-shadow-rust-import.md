- **The daily commit screen now flags shadow-mode changes and import-path changes, Rust ones included, as storage-engine changes, so a gbrain commit there is no longer screened as "no".**

### Changed

- `scripts/retrieval-commit-screen.ts` classes `src/shadow/` as `engine:shadow`, Rust import modules (`rust/**/*import*`, tests and docs still ignored) as `engine:rust import`, and every other `src/**/import*` module as `engine:import path` (CLI help text excluded). Files an earlier rule already matched keep that class: `import-file.ts`, the persistence import modules and the sync and import commands stay `context`, and `import-chunk-reuse.ts` stays `strong`. Tests in `test/eval/retrieval-commit-screen.test.ts`.
