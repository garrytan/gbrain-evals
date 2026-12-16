### Fixed

- Added `--publication <path>` (and `--publication=<path>`) support to [eval/runner/scoreboard.ts](eval/runner/scoreboard.ts) so `check --sums`, sums-only `--receipt` directories, `check --commit`, and `render` verify or print commands against a named campaign's `publication.json` instead of always comparing against the default October Q1 publication pin, failing closed on missing, empty, or conflicting `--publication` arguments (Fixes #350; reported and prototyped by @kvnloo in #840).
