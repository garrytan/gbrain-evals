### Tests run against gbrain v0.60.787.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.776.0 (`3a360389f`) to v0.60.787.0
  (`3174db8e7`), gbrain's newest release on 2026-11-29, 11 releases and 114 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. The N2 contradiction judge and the
  N7 open-loop extractor follow gbrain's new defaults (`claude-haiku-5-5`, `claude-sonnet-5-5`), and the predictive CLI
  arm stops passing `recall --since`, which gbrain removed. No result was rerun.
