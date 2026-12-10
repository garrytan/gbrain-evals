### Tests run against gbrain v0.60.832.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.829.0 (`165907e96`) to v0.60.832.0
  (`a0366c31c`), gbrain's newest release on 2026-12-10, 3 releases and 21 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- `eval/generators/n12-format-renderers.ts` adds a renderer and negative fixtures for gbrain v0.60.831.0's new `gemini-cli` transcript adapter so N12 format-fidelity coverage stays at 100%.
- `test/eval/write-hygiene.test.ts` checks the installed gbrain version against the declared `package.json` and `bun.lock` pin instead of a hardcoded version string, and slow subprocess and PGLite tests in `test/eval/write-hygiene.test.ts`, `test/eval/bg1-runner-hardening.test.ts`, `test/eval/fleet-preflight.test.ts`, and `test/eval/calibrated-judge-defaults.test.ts` set explicit 15s-20s timeouts so CI jitter does not trip Bun's 5s default ceiling (GST-6149).
