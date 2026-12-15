**New keyless checks prove that recent gbrain fixes stay fixed: each one fails on the build before its fix and passes on gbrain master.**

### Added
- `eval/runner/landed-fix-checks.ts` runs fail-first checks for landed gbrain fixes that no nightly check covered, on a scratch PGLite, Postgres or Rust brain, through gbrain's own modules or its command line. It exits 0 on pass, 1 on fail and 69 when the engine cannot run a check, and each result names the gbrain pull request, the fix commit and the pre-fix build it was proven against.
