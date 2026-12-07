### Tests run against gbrain v0.60.814.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.809.0 (`2006bf8fa`) to v0.60.814.0
  (`f7a94e318`), gbrain's newest release on 2026-12-07, 5 releases and 30 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Decouple the frozen BG1-C2 preregistration wiring test (`test/eval/bg1c2-prereg-wiring.test.ts`) from `package.json`'s rolling latest pin so BG1-C2 asserts its own frozen `v0.60.809.0` container launch pin while `package.json` tracks gbrain's newest release.
