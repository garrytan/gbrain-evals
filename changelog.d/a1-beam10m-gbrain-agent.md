### Wire 40-turn gbrain-agent for BEAM-10M with metering proxy, recall and GBRAIN_F6=1

- [eval/runner/systems/gbrain-agent.ts](eval/runner/systems/gbrain-agent.ts) enables `recall` beside `query`,
  `search` and `get_page`, `GBRAIN_F6=1` conversation fact extraction with `safe-chunks` repair during
  `finishIngest`, `imessage-slack` inline-dated transcript rendering so long multi-line turns parse cleanly, and a
  default `token_budget` of 5,500 on F6 `query` calls so `search.query_facts_block` activates automatically, while
  leaving non-F6 callers unchanged and routing all in-process embedding, reranker and extraction HTTP calls through
  `providerProxy` with loopback-only enforcement and scrubbed credential headers.
- [eval/runner/q1/cell.ts](eval/runner/q1/cell.ts) and [eval/runner/metering-proxy.ts](eval/runner/metering-proxy.ts)
  unblock `GbrainAgentSystem` under `opts.providerProxy`, enforce the cell's pinned `GBRAIN_SHA` before running
  in-process, propagate `GBRAIN_F6` launch settings and prompt identity, surface the proxy's real refusal reason on
  fail-closed `budget_not_run` stops, register `BN10-agent` and `BN10-agent-dry` wave definitions, and include
  active addon cells in `pinnedJudgeRouteCaps`.
- [eval/runner/q1/cells/bn10.ts](eval/runner/q1/cells/bn10.ts),
  [eval/runner/q1/cells/bn10-cells.json](eval/runner/q1/cells/bn10-cells.json),
  [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) and
  [eval/runner/q1/cells/schema.json](eval/runner/q1/cells/schema.json) add the 40-turn `bn10-agent` BEAM-10M
  and BEAM-1M ingest addon cells beside the existing single-shot `bn10-newest` cells without modifying frozen cells.
- [eval/runner/bn10/stage0-smoke.ts](eval/runner/bn10/stage0-smoke.ts) and
  [test/eval/gbrain-agent-proxy-f6.test.ts](test/eval/gbrain-agent-proxy-f6.test.ts) add the Stage-0 mechanical
  smoke planner, runner and reporter on public BEAM-1M conversation `1m-16` alongside keyless mock-server
  integration tests covering proxy routing, F6 extraction, `recall`, lease exhaustion, pin enforcement and long-turn
  parsing.
