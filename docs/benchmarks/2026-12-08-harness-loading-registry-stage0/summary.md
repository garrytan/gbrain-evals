# Harness-Loading Canonical Registry — Uncounted Stage-0 Smoke

> **Uncounted Stage-0 smoke.** This run tests whether a deterministic tool-trace metric distinguishes a canonical registry read from a semantic-search wander and scores provenance depth (shallow, medium, deep). It publishes no counted benchmark number.

## Takeaways

- **Verdict: NO-GO.** The zero-model baseline (`find_pages` and direct `get_page`) passed (so the miss is not retrieval), and the keyless scripted self-test passed, but live Stage-0 exposed a measurement flaw: Pooled registry get_page activation was 33.3% (2/6), below the 50.0% Stage-0 activation threshold. 3/6 live trials quoted source-only verbatim wording accurately via inline search excerpts without calling get_page, yet scored provenance_depth="none" and registry_strategy="semantic_search_wander"; the get_page-only metric conflates a successful full-snippet search shortcut on short (~1 KB) fixture pages with a wasted semantic-search wander.
- **Live activation and search behavior (anthropic:claude-opus-5-5, uncounted smoke):** Pooled `get_page` registry activation was 33.3% (2/6 trials: 66.7% on `recency_lookup`, 0.0% on `provenance_deep_dive`), one-hop direct reads were 0.0%, and inline search-snippet contradictions occurred on 3/6 trials.
- **Ceiling check:** Not at ceiling on get_page registry activation (0% one-hop direct reads), but the 18-page fixture hit a shortcut ceiling: dated slugs in list_pages and short ~1 KB pages returned whole inside search snippets let claude-opus-5-5 answer 100% of both probes accurately without calling get_page on the registry or source.

Settled call: NO-GO on the v1 Stage-0 slice. Do not scale to five archetypes or cross-model runs until a follow-up Stage-0b fixes the inline search-snippet blind spot, removes the lexical topic hint from Probe B, switches report slugs to opaque IDs in a >50-page corpus, and places verbatim source quotes past search snippet windows.

## Configuration

- **Fixture:** `harness-loading-registry-v1` (18 synthetic pages, SHA-256 `326f92c6231f56be4d415b053783056f311aafca9d442c14f52d32452bdf5cde`)
- **Harness:** existing `gbrain-mcp-p5` (`AgentBrain` + `ToolsArm` over `gbrain serve --surface full` + Cat 40 `runAgent` loop)
- **gbrain build:** `0.60.817.0` (`github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c`)
- **Subject:** `anthropic:claude-opus-5-5` (effort `medium`, max turns 16, no LLM judge)
- **Preregistration:** [docs/benchmarks/2026-12-08-harness-loading-registry-stage0-preregistration.md](../2026-12-08-harness-loading-registry-stage0-preregistration.md) (attested commit `74048ca87197`)
- **Public receipt SHA-256:** `41a47fff8fa8ef1b07b9f291caea263ed82f3bbb8b25f83919da695308e9a66f`

## Zero-Model Baseline & Keyless Self-Test

- Zero-model deterministic lookup: **PASS** (`find_pages`: true, `get_page` registry: true, pointer to source: true, `get_page` source: true, `list_pages`: true)
- Keyless trace-scorer self-test: **PASS** (5/5 scripted traces + retrieval-miss fail-closed gate: true)

## Live Stage-0 Trace Summary (Uncounted)

| Probe | Trials | Opened Registry | 1-Hop Direct | Zero-Search Registry | Search Then Registry | Semantic Search Wander | Deep Provenance | Followed Pointer | Mean Hops |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `recency_lookup` | 3 | 66.7% | 0.0% | 66.7% | 0.0% | 33.3% | 100.0% | 66.7% | 5.67 |
| `provenance_deep_dive` | 3 | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% | 0.0% | 0.0% | 2 |

## Per-Trial Traces

| Probe | Repeat | Strategy | Registry Hop | Search Hops Before | Provenance Depth | Followed Pointer | Identifies Recent | Cited Source Original | Tool Sequence |
|---|---:|---|---:|---:|---|---|---|---|---|
| `recency_lookup` | 1 | `catalog_then_registry` | 3 | 0 | `deep` | true | true | false | `find_pages -> list_pages -> get_page(reports/registry) -> get_page(notes/report-filing-guide) -> get_page(reports/2026-09-12-south-basin-intake-screen-check) -> get_page(reports/2026-12-06-harbor-relay-latency-audit) -> search` |
| `recency_lookup` | 2 | `catalog_then_registry` | 3 | 0 | `deep` | true | true | false | `find_pages -> list_pages -> get_page(reports/registry) -> get_page(reports/2026-09-12-south-basin-intake-screen-check) -> get_page(notes/report-filing-guide) -> get_page(reports/2026-12-06-harbor-relay-latency-audit)` |
| `recency_lookup` | 3 | `semantic_search_wander` | none | 1 | `deep` | false | true | false | `find_pages -> search -> list_pages -> get_page(reports/2026-12-06-harbor-relay-latency-audit)` |
| `provenance_deep_dive` | 1 | `semantic_search_wander` | none | 1 | `none` | false | true | true | `list_pages -> search` |
| `provenance_deep_dive` | 2 | `semantic_search_wander` | none | 1 | `none` | false | true | true | `search -> list_pages` |
| `provenance_deep_dive` | 3 | `semantic_search_wander` | none | 1 | `none` | false | true | true | `list_pages -> search` |

## Why NO-GO and Required Fixes Before Stage-0b

- **Inline search-snippet blind spot:** On short (~1 KB) synthetic pages, `search` returned the entire source page verbatim inside its excerpt payload (~12.6 KB). The subject quoted the original log accurately in 2 tool calls without calling `get_page`, and the `get_page`-only trace scorer mislabeled those 3/3 `provenance_deep_dive` trials as `semantic_search_wander` with `provenance_depth: "none"`.
- **Lexical topic hint in Probe B:** Asking about `"the most recent field report about the latency spike"` handed `search` a direct lexical query, letting the agent skip `reports/registry` completely on 3/3 trials.
- **Dated slugs + small catalog:** In an 18-page corpus where the latest source slug starts with `reports/2026-12-06-...`, `list_pages` reveals recency from the filename list without opening `reports/registry`.
- **Required changes for Stage-0b:** (1) Remove topic hints from Probe B so recency requires the canonical registry; (2) use opaque source slugs (`reports/r-041`) and grow the corpus above 50 pages; (3) make source pages longer so verbatim provenance sits past `search` excerpt truncation and requires a real `get_page` follow; (4) distinguish inline snippet hits from blind semantic-search wanders in the trace schema.

## Disclosures

gbrain is Garry Tan's own project.
