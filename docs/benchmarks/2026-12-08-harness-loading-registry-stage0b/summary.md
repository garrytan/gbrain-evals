# Harness-Loading Canonical Registry: Uncounted Stage-0b Smoke

> **Uncounted Stage-0b quick look.** This smoke tests the hardened 64-page synthetic registry fixture and payload-verified trace scorer (`harness-loading-trace/v2`). As a quick look, this summary publishes no benchmark numbers, percentages, or trial rates; the uncounted machine-readable trace archive lives in [receipt-public.json](./receipt-public.json).

## Takeaways

- **Verdict: NO-GO.** Keyless baseline and anti-shortcut checks: PASS; keyless scripted self-test and planted-bug aborts: PASS. On one repeat per probe, a topic-neutral, slug-free default `search` call (`query: "new field report arrived"`, without `return_unit: "page"`) leaked all source-only markers and the verbatim instrument log quote inline, tripping the preregistered zero-leak gate.
- **Scorer assessment (snippet delivery vs. wander):** `harness-loading-trace/v2` caught the live snippet leak directly from tool payloads: on the leaking recency trial, where the agent opened `reports/registry` after catalog lookup (`registry_strategy: "catalog_then_registry"`) and never opened the full source page, payload inspection recorded `default_search_leaked_source_provenance: true` and `provenance_depth: "inline_snippet"` (with `answer_grounded_in_search_snippet: false`) and tripped NO-GO automatically. Because every live trial opened `reports/registry`, live traces tested payload-verified snippet delivery detection rather than the unguided `inline_snippet_hit` vs. `semantic_search_wander` strategy split, which remains verified by the deterministic keyless scripted self-test.
- **Observed mechanism (`anthropic:claude-opus-5-5`, uncounted quick look):** On one repeat of each probe, after reading `reports/registry` via `get_page`, the subject ran a verification search with `query: "new field report arrived"` carrying no report slug or topic terms from `reports/rpt-m4q7` (recorded in [receipt-public.json](./receipt-public.json); full raw arguments and returned chunk text are archived in the private raw receipt matching `raw_receipt_sha256`). Because the probe prompt uses the word `arrived` and `reports/rpt-m4q7` contains `arrived` in only one sentence across the whole page (inside `## Root Cause`, `"when the dawn surge arrived"`), `gbrain`'s default search selected that page's merged tail chunk (combining `## Root Cause` and `## Appendix: Instrument Readout`) and returned all source-only markers plus the exact verbatim quote inline. Keyless replay against all 64 frozen pages on pinned `gbrain v0.60.820.0` confirmed that unmodified default `search({ query: "new field report arrived" })` leaks the identical tail chunk at the same rank whether `recency` is omitted, `"off"`, or `"strong"`, whereas removing `arrived` (`query: "new field report"`) selects an earlier chunk with zero source-only markers even when `recency: "strong"` is set.
- **Ceiling assessment (qualitative):** Clean zero-search registry lookup and deep pointer-following stayed below three-quarters with non-`get_page` shortcuts below ceiling, leaving measurable headroom. The subject opened `reports/registry` via `get_page` across every completed trial (never on hop 1) and followed the pointer to `reports/rpt-m4q7` on a later turn on every deep-dive trial with zero ungrounded citations.

Settled call: NO-GO on the Stage-0b canonical-registry slice. Do not scale to five archetypes, add models, or launch a counted comparison until the fixture tail-chunk lexical collision and keyless default-search anti-shortcut gap are resolved.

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
- **Unmodified default `search` bypass (independent of `recency`):** On one trial per probe, default `search` with `query: "new field report arrived"` and no `return_unit: "page"` delivered all source-only markers and the verbatim quote inline (archived in [receipt-public.json](./receipt-public.json); raw call arguments and chunk payload are archived in the private raw receipt). Keyless replay on the frozen fixture against pinned `gbrain v0.60.820.0` confirmed that unmodified default `search` produces the exact same tail-chunk leak with `recency` omitted, `"off"`, or `"strong"`, while dropping `arrived` eliminates the leak even under `recency: "strong"`. Because the query carries no report slug or topic terms from `reports/rpt-m4q7`, a single turn-1 default search with that query would receive the same tail chunk without opening `reports/registry` or calling `get_page` (reproduced in keyless replay; no live trial issued that query on turn 1).
- **Keyless anti-shortcut blind spot:** The five deterministic anti-shortcut queries did not include short probe-derived arrival queries such as `"new field report arrived"`, so earlier chunks or decoy pages outranked the tail chunk during keyless checks.
- **Required changes before any follow-up stage:** (1) Remove probe-shared vocabulary such as `arrived` from the target report's root-cause and appendix tail and keep those sections separated from query-matching text across chunk boundaries; (2) add unmodified default `search` regression queries covering short probe-derived wording (including `"new field report arrived"`) to the deterministic keyless anti-shortcut gate so tail-chunk leaks abort before any paid call.

## Disclosures

gbrain is Garry Tan's own project.
