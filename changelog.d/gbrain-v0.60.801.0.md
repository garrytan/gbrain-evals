### Tests run against gbrain v0.60.801.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.799.0 (`d54f60558`) to v0.60.801.0
  (`543c719a1`), gbrain's newest release on 2026-12-04, 2 releases and 23 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Adds keyless offline verification tests (`test/eval/gbrain-v060801-verification.test.ts`) covering the `#10976`
  temporal-history and self-correction fixes across all BG1-C dev worlds: `120/120` dev20 (`156/156` all-dev)
  `CHANGE_CUE` self-correction recall with `0` static false positives, `300/300` dev20 (`392/392` all-dev)
  single-valued `S6+S7` `DIMENSION_CUES` routing, `0/160` `s5_withdrawn` venue leaks, `in charge of` scope
  narrowing across `160/160` unslotted `S8` queries, and structurally gated unslotted fact cues.
