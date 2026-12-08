# Harness-Loading Canonical Registry: Uncounted Stage-0b Smoke

> **Uncounted Stage-0b quick look.** This smoke tests the hardened 64-page synthetic registry fixture and payload-verified trace scorer (`harness-loading-trace/v2`). As a quick look, this summary publishes no benchmark numbers, percentages, or trial rates; the uncounted machine-readable trace archive lives in [receipt-public.json](./receipt-public.json).

## Takeaways

- **Verdict: NO-GO.** Keyless baseline and anti-shortcut checks: PASS; keyless scripted self-test and planted-bug aborts: PASS. A topic-neutral, slug-free default `search` call with `recency: "strong"` leaked all source-only markers and the verbatim instrument log quote inline without `return_unit: "page"`, tripping the preregistered zero-leak gate.
- **Scorer assessment (snippet shortcut vs. wander):** `harness-loading-trace/v2` fixed Stage-0 v1's blind spot. By inspecting returned tool payloads directly, the scorer caught the default-search tail-chunk leak, classified the recency trace that received the snippet without a full source `get_page` as `provenance_depth: "inline_snippet"` rather than a blind semantic-search wander, and forced NO-GO automatically.
- **Observed mechanism (`anthropic:claude-opus-5-5`, uncounted quick look):** Across both probes, after reading `reports/registry` via `get_page`, the subject ran a verification search `search({ query: "new field report arrived", recency: "strong" })` carrying no report slug or topic terms from `reports/rpt-m4q7`. Because the probe question uses the word `arrived` and `reports/rpt-m4q7` contains `arrived` in only one sentence across the whole page (inside `## Root Cause`, `"when the dawn surge arrived"`), `gbrain`'s `keyword_fill` combined with `recency: "strong"` selected that page's merged tail chunk (containing `## Root Cause` and `## Appendix: Instrument Readout`) as the winning chunk for `reports/rpt-m4q7` and returned every source-only marker plus the exact verbatim quote inline in default search output.
- **Ceiling assessment (qualitative):** Clean zero-search registry lookup and deep pointer-following stayed below three-quarters with non-`get_page` shortcuts below ceiling, leaving measurable headroom. The subject opened `reports/registry` via `get_page` across every completed trial (never on hop 1) and followed the pointer to `reports/rpt-m4q7` on a later turn on every deep-dive trial with zero ungrounded citations.

Settled call: NO-GO on the Stage-0b canonical-registry slice. Do not scale to five archetypes, add models, or launch a counted comparison until the fixture tail-chunk lexical collision and keyless `recency: "strong"` anti-shortcut gap are resolved.

## Configuration

- **Fixture:** `harness-loading-registry-v2` (64 synthetic pages, SHA-256 `65a9c864f85d73b19b384aa7058f9d8ae7be3ca9ea27ff08dfbe37a9265d8aca`)
- **Scorer:** `harness-loading-trace/v2` (deterministic tool-payload inspection, zero LLM judge)
- **Harness:** existing `gbrain-mcp-p5` (`AgentBrain` + `ToolsArm` over `gbrain serve --surface full` + Cat 40 `runAgent` loop)
- **gbrain build:** `0.60.820.0` (`github:garrytan/gbrain#235b12cc36c6378eb80ef980d76ede2634759c79`)
- **Subject:** `anthropic:claude-opus-5-5` (effort `medium`, max turns 16, no LLM judge)
- **Preregistration:** [docs/benchmarks/2026-12-08-harness-loading-registry-stage0b-preregistration.md](../2026-12-08-harness-loading-registry-stage0b-preregistration.md) (attested preregistration commit `f6115e2fda3e`, attested runner commit `b97903228be5`)
- **Uncounted evidence archive:** [receipt-public.json](./receipt-public.json) (SHA-256 `4a7fd8b1aea17deb3fb36e64faea025253281a3acee62fb0a445f95b73a74a0c`, labeled uncounted, `publishable: false`)

## Zero-Model Baseline, Anti-Shortcut & Self-Test

- Zero-model reachability & anti-shortcut: **PASS** (`find_pages`: true, `get_page` registry: true, `get_page` source: true, anti-shortcut: true)
- Keyless scripted self-test & planted-bug aborts: **PASS** (missing-registry abort: true, short-source leak abort: true)

## Why NO-GO and Required Fixes Before Scaling

- **Probe-word lexical collision in the source tail chunk:** Both probes ask which field report `arrived` most recently. In `reports/rpt-m4q7`, `arrived` appears only once across the entire multi-chunk document, inside `## Root Cause`, which `gbrain`'s Markdown chunker greedily merges with `## Appendix: Instrument Readout` (holding the verbatim quote) and `## Follow-Up Action` into a single tail chunk.
- **Default `search` + `recency: "strong"` bypass:** When the agent queried `search({ query: "new field report arrived", recency: "strong" })`, `gbrain`'s `keyword_fill` and strong recency weighting on `effective_date: "2026-12-06"` promoted that tail chunk for `reports/rpt-m4q7` and returned all source-only markers and the verbatim quote inline without `return_unit: "page"`. Because the query used no report slug or title from `reports/rpt-m4q7`, a single turn-1 default search could extract the full source provenance without reading `reports/registry` or calling `get_page`.
- **Keyless anti-shortcut blind spot:** The five deterministic anti-shortcut queries ran default `search` without `recency: "strong"` and did not probe short arrival-word queries, so earlier chunks or decoy pages outranked the tail chunk during keyless checks.
- **Required changes before any follow-up stage:** (1) Remove probe-shared vocabulary such as `arrived` from the target report's root-cause and appendix tail and keep those sections across separate chunk boundaries; (2) expand the deterministic keyless anti-shortcut gate to test `recency: "strong"` and short probe-derived queries so tail-chunk leaks abort before any paid call.

## Disclosures

gbrain is Garry Tan's own project.
