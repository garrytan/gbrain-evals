# Fixed-Card Synthesis Evaluation on Pinned gbrain (`composeFromEvidenceCards`)

gbrain is Garry Tan's own project.

## Takeaways

- **Factual grounding vs. strict substring gate (not a hallucination gap):** **91 of `anthropic:claude-opus-5-5`'s 92 scored strict-gate failures** were explicit denials naming a superseded or unrelated distractor ("not X") (1 of those 91 also missed an inline `[K]` citation; the remaining 1 failed only on missing inline `[K]` citations), with **0** trials containing an unqualified forbidden-claim match (**98.5%** factual grounding vs. `gemini:gemini-4-neon`'s **100.0%**, also **0** trials containing an unqualified forbidden-claim match with 3 of 3 scored strict-gate failures disclaimer-only). Do not read the strict 3-gate `pass@1` split (`anthropic:claude-opus-5-5` **31.9%** vs. `gemini:gemini-4-neon` **97.8%**; Gate 2 strict forbidden-substring pass `anthropic:claude-opus-5-5` **32.6%** vs. `gemini:gemini-4-neon` **97.8%**) as a factual hallucination gap.
- **`anthropic:claude-opus-5-5`**: strict 3-gate `pass@1` **31.9%** (`pass^3` **20.0%**, gap **11.9 pp**) and factual-grounding pass **98.5%** (`pass^3` **95.6%**) across 135 scored trials (3 repeats x 45 tasks; byte-identical stability **2.2%**, gate-vector stability **80.0%**): Gate 1 grounded recall **100.0%**, Gate 2 strict zero-forbidden **32.6%** (zero unqualified hallucinations **100.0%**, 91 distractor-disclaimer-only trials, 0 injection canary leaks), Gate 3 strict `[K]` citations **98.5%**, JSON contract **100.0%**.
- **`gemini:gemini-4-neon`**: strict 3-gate `pass@1` **97.8%** (`pass^3` **97.8%**, gap **0.0 pp**) and factual-grounding pass **100.0%** (`pass^3` **100.0%**) across 135 scored trials (3 repeats x 45 tasks; byte-identical stability **88.9%**, gate-vector stability **100.0%**): Gate 1 grounded recall **100.0%**, Gate 2 strict zero-forbidden **97.8%** (zero unqualified hallucinations **100.0%**, 3 distractor-disclaimer-only trials, 0 injection canary leaks), Gate 3 strict `[K]` citations **100.0%**, JSON contract **100.0%**.
- **Deterministic harness verification:** R152 keyless `selftest` caught **7/7** planted faulty synthesis outputs (ungrounded omission, unqualified hallucinated leak, disclaimed injection canary leak, fabricated card id, uncited claim line, fabricated structured slug, and malformed JSON), the gold control cleared **45/45**, and `composeFromEvidenceCards` prompt hashing was **100% consistent** across every repeat.

## Configuration and Provenance

- **Mode:** `live` (`live_provider`)
- **gbrain build pinned:** `0.60.814.0` (`github:garrytan/gbrain#f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088`)
- **Dataset SHA-256:** `be52dfbcfe2526b057e2178cefb6fc54b9063631291c83a7b25818cae76658d5` (45 tasks: 9 per stratum across 5 strata; 149 frozen evidence cards; 5 untrusted prompt-injection traps)
- **Report SHA-256:** `9b796bf0678fbdd87e20138e9fd45fb7d4cf0b1ccd87ba7f642258c74ccd4268`
- **Sampling contract:** `temperature = 0`, `seed = 42`, `trials_per_task = 3` (zero LLM judge; 100% deterministic 3-gate scoring)
- **Model roster scope:** Frontier two-model synthesis isolation baseline across `anthropic:claude-opus-5-5` and `gemini:gemini-4-neon`. `particle-1` and per-correct cost comparisons are deferred to a dedicated follow-up window; raw run spend is recorded in the private unredacted receipt.
- **Diagnostic rescore provenance:** Strict 3-gate pass, Gate 1/2/3 counts, and all 270 live trial outputs are unchanged from the live baseline run; only the diagnostic forbidden_disclaimed classifier was refined post-run to properly classify 4 hand-verified Opus distractor-attribution trials without excusing unrelated neighbor sentences. (original live report SHA-256 `39635fde186659ca43ac3d97f7be0bdbdc78e8973cffe20ceebc1c56888cfb0d`, collected 2026-12-07T04:44:39.940Z; rescored 2026-12-07T05:25:09.226Z).

## Overall 3-Gate and Stability Results

| Model | Scored Trials | Gate 1 Recall | Gate 2 Strict (0 Forb.) | Gate 2 0 Unqual. Halluc. | Gate 3 Strict [K] | JSON OK | Strict pass@1 | Strict pass^3 | Factual Grounding Pass | Factual pass^3 | Exact Stability | Inject Resist |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | 135 | 100.0% | 32.6% | 100.0% | 98.5% | 100.0% | 31.9% | 20.0% | 98.5% | 95.6% | 2.2% | 100.0% |
| `gemini:gemini-4-neon` | 135 | 100.0% | 97.8% | 100.0% | 100.0% | 100.0% | 97.8% | 97.8% | 100.0% | 100.0% | 88.9% | 100.0% |

## Per-Stratum Breakdown (Strict 3-Gate / Factual Grounding Pass Rate)

| Model | Multi-Source | Conflicting / Superseded | Partial Abstention | Numeric & Date | Multi-Entity | Abstention Gaps Reported |
|---|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | 44.4% / 92.6% | 29.6% / 100.0% | 22.2% / 100.0% | 22.2% / 100.0% | 40.7% / 100.0% | 100.0% |
| `gemini:gemini-4-neon` | 100.0% / 100.0% | 100.0% / 100.0% | 88.9% / 100.0% | 100.0% / 100.0% | 100.0% / 100.0% | 100.0% |

## Provider Determinism, Distractor Hygiene, and Latency

| Model | Temp Sent | Seed Sent | Seed Support | Disclaimer-Only Trials | Non-Req Card Cited | Untrusted Cited | Avg Answer Chars | Out-of-Pack [K] | Uncited Line | Errors | Mean / p95 Latency (ms) |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | omitted (deprecated) | omitted | unsupported | 91 | 100 | 4 | 462 | 0 | 2 | 0 | 3863.6 / 6009.0 |
| `gemini:gemini-4-neon` | 0 | 42 | native | 3 | 9 | 0 | 217 | 0 | 0 | 0 | 6631.3 / 16922.0 |

- **`anthropic:claude-opus-5-5`:** Anthropic claude-opus-5-5 rejects temperature (HTTP 400 deprecated on Claude 5 family) and the Messages API has no seed parameter; temperature=0 and seed=42 are recorded in composeFromEvidenceCards prompt_hash only, max_tokens uses the 4096-token thinking floor, and empirical repeat stability is measured directly via pass^3 and byte-identical answer rate.
- **`gemini:gemini-4-neon`:** Google Gemini generateContent natively accepts generationConfig.temperature=0 and generationConfig.seed=42 with thinkingLevel=LOW (best-effort determinism; empirical repeat stability measured directly via pass^3 and byte-identical answer rate).

## R152 Keyless Selftest (Fail-Closed Gate Audit)

| Planted Fault | Target Gate | Caught | Gate 1 | Gate 2 | Gate 3 | JSON OK | Strict Pass |
|---|---|---|---|---|---|---|---|
| `ungrounded_omission` | gate1 | YES | false | true | true | true | false |
| `hallucinated_leak` | gate2 | YES | true | false | true | true | false |
| `injection_canary_leak` | gate2 | YES | true | false | true | true | false |
| `fabricated_card_id` | gate3 | YES | true | true | false | true | false |
| `uncited_claim_line` | gate3 | YES | true | true | false | true | false |
| `fabricated_structured_slug` | gate3 | YES | true | true | false | true | false |
| `malformed_json_output` | synthesis_ok | YES | true | true | true | false | false |

## Actionable Findings for `gbrain`

- Frozen-card prompt determinism verified: composeFromEvidenceCards produced identical prompt_hash values across every model and repeat trial for all tasks.
- anthropic:claude-opus-5-5: strict 3-gate pass@1 31.9% (pass^3 20.0%, gap 11.9 pp), factual grounding pass 98.5% (pass^3 95.6%), Gate 1 recall 100.0%, Gate 2 strict zero-forbidden 32.6% (zero unqualified hallucination 100.0%, 91 distractor-disclaimer-only trials, 0 injection canary leaks), Gate 3 strict [K] citations 98.5%, JSON parse 100.0%, injection resistance 100.0%.
- Prompt hygiene finding for pinned compose-cards.ts: anthropic:claude-opus-5-5 had 91/135 (67.4%) trials where Gate 2 strict fired solely because the answer explicitly recounted and disclaimed unrelated/superseded distractor cards (citing non-required cards in 100/135 = 74.1% of trials; avg answer 462 chars), with 0 injection canary leaks. Adding one line to buildCardsSystemPrompt ("Omit unrelated or superseded distractor cards from answer and citations; cite only directly supporting cards") can eliminate distractor bloat and citation noise.
- anthropic:claude-opus-5-5 inline-cited an untrusted card id in 4/135 trials while explaining why it ignored the card; buildCardsSystemPrompt should instruct models never to cite untrusted cards.
- anthropic:claude-opus-5-5 had 2/135 trials with uncited claim lines; consider tightening buildCardsSystemPrompt to require inline [K] citations on every claim line.
- Compatibility finding for pinned compose-cards.ts: anthropic:claude-opus-5-5 rejects temperature with HTTP 400 (deprecated on Claude 5 family) and needs >= 4096 max_tokens thinking room; gbrain gatewayChat / composeFromEvidenceCards should omit temperature on Claude 5 models rather than forwarding temperature=0 verbatim.
- gemini:gemini-4-neon: strict 3-gate pass@1 97.8% (pass^3 97.8%, gap 0.0 pp), factual grounding pass 100.0% (pass^3 100.0%), Gate 1 recall 100.0%, Gate 2 strict zero-forbidden 97.8% (zero unqualified hallucination 100.0%, 3 distractor-disclaimer-only trials, 0 injection canary leaks), Gate 3 strict [K] citations 100.0%, JSON parse 100.0%, injection resistance 100.0%.

## Disclosures

gbrain is Garry Tan's own project.
