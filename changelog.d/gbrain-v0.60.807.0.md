### Tests run against gbrain v0.60.807.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.805.0 (`4caeb7a3a`) to v0.60.807.0
  (`deb2571b0`), gbrain's newest release on 2026-12-05, 2 releases and 5 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No published result was rerun.
- Opts `eval/systems/gbrain-defaults/shim.py` MCP `tools/call` requests into full retrieval metadata
  (`_meta: { include_meta: true, hot_memory: "off" }`) so gbrain `v0.60.801.0+` lean MCP responses (`#10989`) preserve
  the full `_meta.retrieval` block checked by `classify_query_meta` without enabling hot-memory injection.
