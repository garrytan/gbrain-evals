**Filtered search now scores Rust's vector results against the candidate window Rust really uses, so a Rust recall below 1.0 means lost results again.**

### Fixed

- `eval/runner/filtered-search-slice.ts` scored Rust's vector arm against a reference that boosts every chunk, the rule Rust used before rust-engine 3963289c17. Since that commit Rust ranks only a candidate window of the nearest `offset + max(limit*5, 100)` chunks, widened four times over at most three times while it holds too few pages, so the old reference read about 0.84 to 0.89 on cells where Rust lost nothing. The reference now applies that window, and `--rust-vector-rule every-chunk` keeps the old rule for older Rust builds. The rule in use is written to `summary.json` as `vector_reference_rule`.

### Added

- `test/eval/filtered-search-slice.test.ts` pins the PGLite and Postgres pool, the Rust window with its widening limits and offset, and the every-chunk rule.
