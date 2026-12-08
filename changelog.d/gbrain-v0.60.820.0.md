### Tests run against gbrain v0.60.820.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.817.0 (`f81621760`) to v0.60.820.0
  (`235b12cc3`), gbrain's newest release on 2026-12-08, 3 releases and 25 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Compatibility updates for changes shipped in gbrain v0.60.818.0 through v0.60.820.0:
  - `test/support/no-provider-keys.ts` now blanks `YOUTUBE_API_KEY` (read by gbrain's published-works YouTube helper).
  - `eval/runner/openclaw-prefix-churn.ts` passes a canonical owner OpenClaw session key (`agent:main:<sessionId>`) so
    gbrain's fail-closed session-scope privacy gate admits the audit's owner sessions.
  - `types/node-zlib-compat.d.ts`, `types/jsquash-wasm-compat.d.ts`, and `types/jsquash-png-encode.d.ts` declare
    `zlib.crc32`, the `@jsquash/png` WASM asset default path, and `@jsquash/png/encode.js` `init` for TypeScript
    typechecking against gbrain's document converter guards.
