# Harness-Loading Canonical Registry — Uncounted Stage-0 Smoke

> **Uncounted Stage-0 smoke.** This run tests whether a deterministic tool-trace metric distinguishes a canonical registry read from a semantic-search wander and scores provenance depth (shallow, medium, deep). It publishes no counted benchmark number.

## Takeaways

- **Verdict: NO-GO.** Zero-model baseline: PASS (miss is not retrieval); keyless trace-scorer self-test: PASS. Reasons: Pooled registry get_page activation was 33.3% (2/6), below the 50.0% Stage-0 activation threshold. 3/6 live trials quoted source-only verbatim wording accurately via inline search excerpts without calling get_page, yet scored provenance_depth="none" and registry_strategy="semantic_search_wander"; the get_page-only metric conflates a successful full-snippet search shortcut on short (~1 KB) fixture pages with a wasted semantic-search wander.
- **Live activation and search behavior (anthropic:claude-opus-5-5, uncounted smoke):** Pooled `get_page` registry activation was 33.3% (2/6 trials: 66.7% on `recency_lookup`, 0.0% on `provenance_deep_dive`), one-hop direct reads were 0.0%, and inline search-snippet contradictions occurred on 3/6 trials.
- **Ceiling check:** Not at ceiling on get_page registry activation (0.0% one-hop direct reads, 33.3% pooled registry activation), but the fixture hit a shortcut ceiling: anthropic:claude-opus-5-5 identified the recent report on 100.0% of recency_lookup trials and quoted source-only wording on 100.0% of provenance_deep_dive trials while calling get_page on 0.0% of provenance_deep_dive trials because short pages returned whole inside search snippets.

Settled call: NO-GO on the v1 Stage-0 slice. Do not scale to five archetypes or cross-model runs until a follow-up Stage-0b fixes the inline search-snippet blind spot, removes the lexical topic hint from Probe B, switches report slugs to opaque IDs in a >50-page corpus, and places verbatim source quotes past search snippet windows.

## Configuration

- **Fixture:** `harness-loading-registry-v1` (18 synthetic pages, SHA-256 `326f92c6231f56be4d415b053783056f311aafca9d442c14f52d32452bdf5cde`)
- **Harness:** existing `gbrain-mcp-p5` (`AgentBrain` + `ToolsArm` over `gbrain serve --surface full` + Cat 40 `runAgent` loop)
- **gbrain build:** `0.60.817.0` (`github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c`)
- **Subject:** `anthropic:claude-opus-5-5` (effort `medium`, max turns 16, no LLM judge)
- **Preregistration:** [docs/benchmarks/2026-12-08-harness-loading-registry-stage0-preregistration.md](../2026-12-08-harness-loading-registry-stage0-preregistration.md) (attested commit `74048ca87197`)
- **Public receipt SHA-256:** `6ac75258a7f4b4eebb1cc91634bd6d78535c1c085912c64635e7a125147720d3`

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

- **Inline search-snippet blind spot:** On 3/6 live trials, `search` returned enough of the short synthetic source page inline for the subject to quote source-only wording accurately without calling `get_page`, while the `get_page`-only trace scorer labeled those trials `semantic_search_wander` with `provenance_depth: "none"`.
- **Fixture shortcut & Probe B design (0.0% registry activation on `provenance_deep_dive`):** Naming the latency-spike topic in Probe B handed `search` a direct lexical query, and dated slugs in the 18-page catalog let `list_pages` expose recency by filename.
- **Required changes for Stage-0b:** (1) Remove lexical topic hints from Probe B so recency requires opening the canonical registry; (2) replace dated report slugs with opaque IDs in a >50-page corpus; (3) place verbatim source provenance past `search` excerpt truncation so a real `get_page` pointer follow is required; (4) track inline snippet hits separately from blind semantic-search wanders in the trace schema.

## Disclosures

gbrain is Garry Tan's own project.
