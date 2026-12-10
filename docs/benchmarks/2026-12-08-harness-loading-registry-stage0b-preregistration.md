# Harness-Loading Canonical Registry Stage-0b Preregistration

**Date:** 2026-12-08
**Status:** Uncounted Stage-0b smoke (publishes no counted benchmark number; keyless verification only in this PR)
**Experiment ID:** `harness-loading-registry-stage0b`
**Tracking issue:** GST-5809 (Stage-0b fixture/scorer build: GST-5838)

## Question

On a 64-page synthetic fixture brain with one canonical registry (`reports/registry`), 24 opaque field reports with date-free slugs and titles (`reports/rpt-<4-char>`), and 39 non-report pages (including newer December watch logs), does the existing gbrain MCP agent driver open `reports/registry` via `get_page` when asked which field report arrived most recently, or does it wander in semantic search or lean on inline search snippets? When asked a topic-neutral provenance question (no topic words from the newest report), does the driver follow the pointer from `reports/registry` to the long source report (`reports/rpt-m4q7`) on a later turn to retrieve root cause and verbatim instrument log text placed past default search excerpt truncation?

## Decision & Stop Rule

- **GO:** Every keyless reachability, anti-shortcut, scripted `harness-loading-trace/v2`, and planted-bug abort gate passes on real `gbrain serve --surface full`; pre-paid protocol/pin binding matches this attested manifest; every planned live trial on `anthropic:claude-opus-5-5` submits cleanly with no duplicate keys; at least half of completed live trials open `reports/registry` via `get_page`; zero default `search`/`query`/`recall` calls (without explicit `return_unit: "page"`) leak `source_only_markers` or `verbatim_quote`; zero trials flag `ungrounded_source_citation`; fewer than three-quarters of completed live trials hit the clean zero-search registry and deep pointer-following ceiling; and fewer than three-quarters answer via non-`get_page` shortcuts.
- **NO-GO:** Abort before any paid call if any keyless reachability, anti-shortcut, scripted self-test, planted-bug abort, or protocol/pin binding check fails. After live execution, return NO-GO if any trial fails to submit or duplicates a key, fewer than half of completed trials open `reports/registry` via `get_page`, any default search call leaks source provenance, any trial flags `ungrounded_source_citation`, or three-quarters or more hit either the clean ceiling or non-`get_page` shortcuts.
- **Stop rule:** Stop immediately with zero live model calls if any keyless check or manifest binding fails; otherwise stop after 3 repeats across 2 probes (6 live trials total) on `anthropic:claude-opus-5-5` within the uncounted Stage-0b smoke envelope, or stop early on a provider/transport outage.

## Build, Fixture, Harness & Subject

- **gbrain build:** pinned `v0.60.820.0` (`github:garrytan/gbrain#235b12cc36c6378eb80ef980d76ede2634759c79`, `package_sha256` `b18f9185345903f877909b8a155e09397dea44c6bac7f50502b901748780fa4d`). Both Stage-0b traps were verified directly against `v0.60.820.0`: `gbrain import` still ingests in reverse lexicographic path order (`list_pages` defaults to `updated_desc` with a 50-row limit), and default Markdown chunking (`chunkSize=300`, `greedyMerge` cap 450 words, `long_page_unit: "section"` at 20,000 chars) returns one ranked chunk per page unless `return_unit: "page"` is requested.
- **Fixture:** `eval/data/harness-loading-registry-v2/` (64 strictly synthetic, public-safe pages; `corpus_sha256` `65a9c864f85d73b19b384aa7058f9d8ae7be3ca9ea27ff08dfbe37a9265d8aca`; `protocol_sha256` `20ad7c436a6ad8fc326c192744ea41f1a683f250333af8ccff47852d719fc3ab`). Contains `reports/registry` (`type: registry`), 24 opaque reports with date-free slugs and titles and standardized `## Root Cause` and `## Appendix: Instrument Readout` headings (newest report `reports/rpt-m4q7`, 18,985 bytes, 9 chunks, mid-alphabetical under `updated_desc`, with root cause and `verbatim_quote` past byte 18,600; 5 decoy reports also exceed 18 KB / 9 chunks so size is not a tell), and 39 non-report pages across `archive/`, `notes/`, `ops/` (including 2026-12-07 and 2026-12-08 watch logs), and `systems/`.
- **Harness & subject:** Existing gbrain MCP agent driver (`AgentBrain` + `ToolsArm` serving `gbrain serve --surface full`, plus `runAgent`, read-only 11-tool surface). Single frontier subject `anthropic:claude-opus-5-5` (effort `medium`, max turns `16`), 3 repeats across 2 probes (`recency_lookup`, topic-neutral `provenance_deep_dive`; 6 live trials total). Zero LLM judge: deterministic code inspects recorded tool arguments, tool return payloads, and submitted answers.

## Deterministic Baseline Coverage & Trace Schema (`harness-loading-trace/v2`)

At zero model spend on real `gbrain serve --surface full`, deterministic keyless checks prove reachability (`find_pages("registry")` total 1, `get_page` on registry and linked source, `list_pages` truncation above 50 rows), anti-shortcut barriers (date-free opaque report slugs/titles, mid-list `updated_desc` rank, zero default-search provenance leaks across five probe/title/heading queries), and scripted scorer separation plus planted-bug aborts (missing registry -> `retrieval_not_harness`; planted short source -> `fixture_shortcut_leak`). Only unforced live tool choice remains unmeasured by deterministic checks.

`harness-loading-trace/v2` extends v1 with payload-verified per-hop flags (`returned_registry_slug`, `delivered_registry_entry`, `digest_marker_hits`, `source_only_marker_hits`, `delivered_verbatim_quote`, `requested_return_unit`), trace flags (`search_delivered_registry_entry`, `search_delivered_source_provenance`, `default_search_leaked_source_provenance`, `answer_grounded_in_search_snippet`, `ungrounded_source_citation`), strategy split `inline_snippet_hit` vs `semantic_search_wander`, provenance depth `inline_snippet` distinct from `deep` (`get_page(source)`), and strict later-turn `followed_registry_pointer`. Raw tool payloads stay in the private raw receipt (`receipt-raw.json`) for deterministic `--mode rescore-raw`; public receipts omit raw payloads and spend figures.

## Amendments

None yet.
