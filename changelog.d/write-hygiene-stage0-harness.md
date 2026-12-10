### Write-path hygiene Stage-0 harness and keyless selftest (GST-6095)

- Added `eval/runner/write-hygiene/` for Investigation 1 (closed read-write loop and retrieval decay) over real `gbrain v0.60.829.0` in-memory PGLite: 10 deterministic multi-session workstreams (7 sessions, 49 turns, 6 quiz items each), three comparable write policies (`raw_archive_only`, `unconstrained_writes`, `compile_on_close`), a deterministic zero-LLM exact-value and stale-trap scorer, a keyless planted-bug `--selftest` (`stale-claim-leak`, `duplicate-page-bloat-flood`, `dropped-fact`), and a fail-closed `--stage0` CLI wired for `anthropic:claude-opus-5-5`, `gemini:gemini-4-neon`, and `particle:particle-1`.
- Added keyless test coverage in `test/eval/write-hygiene.test.ts`.
