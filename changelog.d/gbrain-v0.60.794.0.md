### Tests run against gbrain v0.60.794.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.793.0 (`e463caf11`) to v0.60.794.0
  (`54bee78af`), gbrain's newest release on 2026-12-02, 1 releases and 11 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Syncs `eval/runner/budget-ledger.ts` with gbrain v0.60.794.0's December 1 vendor rates for
  `gemini-4-hydrogen`, `claude-fable-5-2`, `deepseek-v4-pro`, `deepseek-v4.1-flash-1017`, `grok-4.7`, and
  `muse-spark-1.3`, and adds keyless regression tests for the widened 10-slot temporal history arm,
  opt-in `GBRAIN_F6=1` inline extraction on incremental writes, and Gemini 4 pricing and default-thinking support.
- Aligns keyless `stage0-smoke.ts --keyless` rehearsals and keyless `gbrain-agent-proxy-f6` tests to the installed
  `gbrain` build when no explicit `--gbrain` overlay is given, while keeping paid Stage-0 runs and frozen wave
  manifests strictly pinned to their preregistered release.
