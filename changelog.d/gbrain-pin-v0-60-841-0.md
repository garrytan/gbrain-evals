### Tests run against gbrain v0.60.841.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.838.0 (`e5b21373f`) to v0.60.841.0
  (`1798513af`), gbrain's newest release on 2026-12-12, 3 releases and 20 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- [docs/README.md](docs/README.md) updates the `past-chat-actions` row from "preregistered, not yet run" to
  shelved after two saturated Stage-0 smokes ([garrytan/gbrain-evals#818](https://github.com/garrytan/gbrain-evals/pull/818)
  and [garrytan/gbrain-evals#820](https://github.com/garrytan/gbrain-evals/pull/820)), with no paid pilot run
  and product findings handed off upstream.
- Compatibility updates for gbrain v0.60.841.0: add `refuse_lowering` to `put_page`, `edit_page`, and
  `append_page` in `DECLARED_TOOL_ARG_KEYS` ([eval/runner/handoff-bus/call-log.ts](eval/runner/handoff-bus/call-log.ts)),
  return an empty unbilled model list for startup `GET /v1/models` probes in the mocked OpenAI embedding
  test ([test/eval/longmemeval-metrics.test.ts](test/eval/longmemeval-metrics.test.ts)), and parse leading JSON
  ahead of trailing MCP notice blocks in [eval/runner/harness-loading-registry.ts](eval/runner/harness-loading-registry.ts).
