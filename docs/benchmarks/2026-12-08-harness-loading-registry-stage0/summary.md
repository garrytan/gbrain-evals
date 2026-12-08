# Harness-Loading Canonical Registry: Uncounted Stage-0 Smoke

> **Uncounted Stage-0 quick look.** This smoke tests whether a deterministic tool-trace metric distinguishes a canonical registry read from a semantic-search wander and scores provenance depth (shallow, medium, deep). As a quick look, this summary publishes no benchmark numbers or trial rates; the uncounted machine-readable trace archive lives in [receipt-public.json](./receipt-public.json).

## Takeaways

- **Verdict: NO-GO.** Zero-model baseline: PASS (miss is not retrieval); keyless trace-scorer self-test: PASS. Inline search snippets returned the full short source page without a get_page call, so the get_page-only trace scorer could not distinguish a successful snippet shortcut from a wasted semantic-search wander. Direct get_page registry activation stayed below the Stage-0 activation floor.
- **Observed mechanism (anthropic:claude-opus-5-5, uncounted quick look):** On provenance deep-dive trials, `search` returned the whole short source page inside its snippet, so the agent quoted the verbatim original text without calling `get_page` and the `get_page`-only scorer labeled those traces as semantic-search wanders with no provenance. On recency trials, the agent reached `reports/registry` only after catalog listing or search rather than on hop 1.
- **Ceiling assessment (qualitative):** Direct one-hop registry loading did not hit ceiling, but the fixture hit a search-snippet shortcut ceiling because short synthetic pages returned whole inside search excerpts.

Settled call: NO-GO on the v1 Stage-0 slice. Do not scale to five archetypes or cross-model runs until a follow-up Stage-0b fixes the inline search-snippet blind spot, removes the lexical topic hint from Probe B, switches report slugs to opaque IDs in a larger corpus, and places verbatim source quotes past search snippet windows.

## Configuration

- **Fixture:** `harness-loading-registry-v1` (18 synthetic pages, SHA-256 `326f92c6231f56be4d415b053783056f311aafca9d442c14f52d32452bdf5cde`)
- **Harness:** existing `gbrain-mcp-p5` (`AgentBrain` + `ToolsArm` over `gbrain serve --surface full` + Cat 40 `runAgent` loop)
- **gbrain build:** `0.60.817.0` (`github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c`)
- **Subject:** `anthropic:claude-opus-5-5` (effort `medium`, max turns 16, no LLM judge)
- **Preregistration:** [docs/benchmarks/2026-12-08-harness-loading-registry-stage0-preregistration.md](../2026-12-08-harness-loading-registry-stage0-preregistration.md) (attested commit `74048ca87197`)
- **Uncounted evidence archive:** [receipt-public.json](./receipt-public.json) (SHA-256 `e41f051896b6046dc1469c6ab74e31b23dec5416f6aa7166f55f38261dca2ca1`, labeled uncounted)

## Zero-Model Baseline & Keyless Self-Test

- Zero-model deterministic lookup: **PASS** (`find_pages`: true, `get_page` registry: true, pointer to source: true, `get_page` source: true, `list_pages`: true)
- Keyless trace-scorer self-test: **PASS** (scripted strategy/provenance checks + retrieval-miss fail-closed gate: true)

## Observed Live Behavior (Uncounted Quick Look)

- **`recency_lookup` (Probe A):** The agent sometimes opened `reports/registry` after catalog listing (`find_pages` / `list_pages`) and followed its pointer to the latest source report, never on hop 1, and wandered via search on another trace.
- **`provenance_deep_dive` (Probe B):** The agent never called `get_page` on either `reports/registry` or the source report. Because `search` returned the short source report whole inside its excerpt, the agent quoted the verbatim original log straight from the search snippet while the `get_page`-only trace scorer classified those traces as `semantic_search_wander` with `provenance_depth: "none"`.
- **Evidence archive:** Per-trial tool sequences and uncounted diagnostics are archived in [receipt-public.json](./receipt-public.json) (`publishable: false`, `uncounted_stage0_smoke: true`).

## Why NO-GO and Required Fixes Before Stage-0b

- **Inline search-snippet blind spot:** On provenance deep-dive trials, the subject called `search` without `get_page` and answered with source-only verbatim wording delivered whole inside search excerpts, while the `get_page`-only trace scorer labeled those traces `semantic_search_wander` with `provenance_depth: "none"`. The scorer could not tell a successful snippet shortcut from a wasted wander.
- **Fixture shortcut and Probe B design:** Naming the latency-spike topic in Probe B gave `search` a direct lexical query, and dated slugs in the small synthetic catalog let `list_pages` expose recency by filename.
- **Required changes for Stage-0b:** (1) Remove lexical topic hints from Probe B so recency requires opening the canonical registry; (2) replace dated report slugs with opaque IDs in a larger corpus; (3) place verbatim source provenance past `search` excerpt truncation so a real `get_page` pointer follow is required; (4) record whether source-only markers appeared in returned search snippets so inline snippet delivery is separated from blind semantic-search wanders.

## Retrospective Gate Clarification

The live Stage-0 quick look ran on attested commit `74048ca87197`. The initial code gate in that commit checked only baseline pass, self-test pass, and trial submission, which initially printed GO. After inspecting the live traces, which showed low direct `get_page` registry activation and inline search-snippet contradictions, we added explicit activation and zero-contradiction gates to enforce the preregistration's qualitative requirement (distinguishing registry reads from semantic-search wanders) and rescored the untouched live raw receipt at zero extra API calls to conservative **NO-GO**.

## Disclosures

gbrain is Garry Tan's own project.
