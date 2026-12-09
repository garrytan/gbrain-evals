### Tests run against gbrain v0.60.826.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.820.0 (`235b12cc3`) to v0.60.826.0
  (`8c0b5c12a`), gbrain's newest release on 2026-12-09, 6 releases and 27 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Compatibility update for gbrain v0.60.824.0:
  - `test/support/no-provider-keys.ts` now blanks `GBRAIN_RELAY_YOUTUBE_API_KEY` (read by gbrain's new relay
    YouTube catalog helper).
