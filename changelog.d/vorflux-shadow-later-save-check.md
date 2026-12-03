**Engine edge checks: the later save to a page is kept under shadow write comparison, and the pre-read check matches gbrain without pre-reads.**

### Added

- New engine edge check `shadow-later-save-kept`. Shadow mode can sample writes to compare them with the Rust copy. With every write sampled, two near-same-time saves to one page must store the later one. On gbrain master, Postgres stores the earlier value on three of five write paths, and the check scores that as `known_ts_bug` (gbrain PR #10623 proposes the fix). PGLite keeps the later save. Pass `--expect-fixed shadow-later-save-kept` against a fix branch to score a loss as `fail`.

### Fixed

- `shadow-preread-failure-keeps-saves` no longer fails gbrain builds that have PR #10801, which removed shadow mode's pre-read on purpose. The check now tests what a user sees: every save is kept, and the change list covers every saved row, by a table-level item or by a row-level item whose selector names the row (a row-level item with `before_keys: null` is valid). It still makes any pre-read fail, so it still fails a build that loses a save when a pre-read fails (gbrain 783bcde63e on Postgres).
