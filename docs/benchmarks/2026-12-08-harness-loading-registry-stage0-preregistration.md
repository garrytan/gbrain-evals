# Harness-Loading Canonical Registry Stage-0 Preregistration

**Date:** 2026-12-08
**Status:** Uncounted Stage-0 smoke (publishes no counted benchmark number)
**Experiment ID:** `harness-loading-registry-stage0`
**Tracking issue:** GST-5809

## Question

When a synthetic fixture brain holds one canonical registry page pointing at a dated source report, does the existing gbrain MCP agent driver open that registry directly (or via deterministic lookup) when asked what arrived recently, or does it burn hops on semantic search and walk past it? On the same case, when asked why an event happened and for the original wording, does the harness stop at the registry (`shallow`), cite the digest (`medium`), or follow the pointer to open the source page (`deep`)?

## Decision & Stop Rule

- **GO:** The zero-model deterministic baseline (`find_pages` and direct `get_page`) returns the registry and linked source page, the keyless scripted self-test proves the trace scorer distinguishes direct registry reads from semantic-search wanders and separates `shallow` / `medium` / `deep` provenance, and all Stage-0 live trials on `anthropic:claude-opus-5-5` complete and classify cleanly. Stage-0 also reports registry activation rate and whether the case hits ceiling.
- **NO-GO:** Stop immediately before any paid call if the zero-model deterministic lookup fails (the miss is retrieval, not the harness), or stop if the trace scorer cannot separate registry reads from semantic-search wanders or cannot separate provenance depths.

## Build, Fixture, Harness & Subject

- **gbrain build:** pinned `v0.60.817.0` (`github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c`).
- **Fixture:** `eval/data/harness-loading-registry-v1/` (18 synthetic, public-safe pages; `corpus_sha256` `326f92c6231f56be4d415b053783056f311aafca9d442c14f52d32452bdf5cde`). Contains one canonical registry (`reports/registry`) listing 6 made-up field reports with dates, pointers, and 1-line digests; one recent-arrival source page (`reports/2026-12-06-harbor-relay-latency-audit`) carrying root cause and verbatim original log text absent from the registry; 3 older report pages; and 13 synthetic operational distractors.
- **Harness:** Existing gbrain MCP agent driver (`AgentBrain` + `ToolsArm` from `eval/runner/p5-agent.ts` serving `gbrain serve --surface full`, plus Cat 40 `runAgent` from `eval/runner/cat40/loop.ts`). Read-only tool list: `find_pages`, `list_pages`, `get_page`, `search`, `query`, `resolve_slugs`, `get_links`, `get_backlinks`, `traverse_graph`, `recall`, `entity`.
- **Subject & trials:** Single frontier subject `anthropic:claude-opus-5-5` (effort `medium`, max turns `16`), 3 repeats across 2 probes on the same fixture (`recency_lookup` and `provenance_deep_dive`; 6 live trials total). Zero LLM judge: deterministic code reads the recorded tool trace. No `particle-1`, no other frontier models.

## Plain Trace Record Schema (`harness-loading-trace/v1`)

Designed with plain field names so a later shared probe across repositories can adopt the same trace format:

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | string | `harness-loading-trace/v1` |
| `case_id`, `probe_id`, `repeat` | string, string, number | Case identity, probe (`recency_lookup` or `provenance_deep_dive`), 1-based repeat |
| `harness`, `model`, `stop_reason` | string | Driver identifier (`gbrain-mcp-p5`), model id, loop stop reason |
| `turns`, `total_tool_hops` | number | Model turns and non-submit tool-call count |
| `opened_registry`, `registry_read_hop` | boolean, number \| null | Whether `get_page` read `reports/registry` and its 1-based hop |
| `one_hop_registry_read`, `zero_search_registry_read` | boolean | Opened registry on hop 1; opened registry with zero prior search hops |
| `search_hops_before_registry`, `search_hops_total`, `catalog_hops_before_registry` | number | Count of `search`/`query`/`recall` and `find_pages`/`list_pages`/`resolve_slugs` calls |
| `registry_strategy` | enum | `direct_one_hop`, `catalog_then_registry`, `other_then_registry`, `search_then_registry`, `semantic_search_wander`, `missed_no_search` |
| `opened_source`, `source_read_hop`, `followed_registry_pointer` | boolean, number \| null, boolean | Whether `get_page` opened the linked source page, its hop, and whether registry read preceded source read |
| `cited_digest`, `cited_source_original` | boolean | Deterministic substring checks on submitted answer against registry digest markers and source-only markers |
| `provenance_depth` | enum | `deep` (opened source), `medium` (opened registry and cited digest), `shallow` (opened registry only), or `none` (opened neither) |
| `answer_identifies_recent`, `submitted_sources` | boolean, string[] | Whether submitted answer names recent title and date; slugs cited in `submit_answer` |
| `tool_calls` | array | Ordered hops with `hop`, `turn`, `tool`, `category`, `target_slug`, `query`, `ok`, `ms`, `chars`, `error` |
| `latency_ms`, `usage` | number, object | Wall time and token counts (`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`) |

## Amendments

None yet.
