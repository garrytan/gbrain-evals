**New keyless checks catch six gbrain bugs in private facts and private citations that the nightly checks missed.**

### Added
- `eval/runner/missed-bug-checks.ts` runs fail-first checks on a scratch PGLite, Postgres or Rust brain and exits 0 on pass, 1 on fail and 69 when the engine cannot run a check.
- Three checks cover facts. A fact made private stays private when an older extraction lands after it, a forgotten fact stays forgotten when a fact pass runs during the forget, and one older bad extraction entry no longer marks a page as not extractable.
- Three checks cover private citations. A reader who cannot open a private page sees no citation of it through Windows line endings, through an old path left by a rename, or through `entity_timeline`.
- Cat 9 free checks now run on Postgres and Rust brains as well as PGLite when `GBRAIN_EVAL_ENGINE` asks for them, and a check the Rust engine refuses is reported as not covered instead of failed.
