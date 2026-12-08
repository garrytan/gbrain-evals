### Tests run against gbrain v0.60.820.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.817.0 (`f81621760`) to v0.60.820.0
  (`235b12cc3`), gbrain's newest release on 2026-12-08, 3 releases and 25 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- gbrain now reads `YOUTUBE_API_KEY` in its published-works YouTube helper, so `test/support/no-provider-keys.ts` blanks
  `YOUTUBE_API_KEY` in tests alongside the other keys gbrain reads at the pin.
