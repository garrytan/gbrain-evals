# Window-sized chats on gbrain v0.60.829.0 with date-repack vs whole-conversation paste (LoCoMo10, 200 questions)

Measured 2026-12-10. Tracking issues: GST-6062 (parent), GST-6063 (PR 1), GST-6079 (PR 2). Preregistration: [2026-12-09-locomo10-date-repack-v060829-preregistration.md](2026-12-09-locomo10-date-repack-v060829-preregistration.md) (registry ID `2026-12-09-locomo10-date-repack-v060829`, preregistration commit `e06cc93e1beef0ca08c8b04fafd31718110eb0e2`, runner commit `ec0c29f6349bdb6c8309ea29c1dd636fabfa30ee`).
Measured on pinned gbrain **`v0.60.829.0`** (commit `165907e964c651b8693c64ce50a370f2cc0b7d4b`, `package_sha256` `e37b024c67a1481ed55f6fc77030cf72cdcf7c960fc433d83d92a43ea64fc4ed`), held constant across preflight, the 10-question per-arm pilots, and all counted stages with `dateRepack: true`.
Machine-readable summary: [report.json](2026-12-09-locomo10-date-repack-v060829/report.json) · Blind judge panel check: [r138-judge-check.json](2026-12-09-locomo10-date-repack-v060829/r138-judge-check.json) · Pilots: [r111-pilots.json](2026-12-09-locomo10-date-repack-v060829/r111-pilots.json) · Records: [judgments.jsonl](2026-12-09-locomo10-date-repack-v060829/records/judgments.jsonl), [retrievals.jsonl](2026-12-09-locomo10-date-repack-v060829/records/retrievals.jsonl).

Settled call: replace README Row 6 with the counted `v0.60.829.0` `--date-repack` scoreboard and archive the superseded `v0.60.806.0` Row 6 entry with a plain note that the earlier shootout adapter dropped `title` and `effective_date` before packing.

Every accuracy number below was graded strictly cross-family by `openai:gpt-6.2-astra` (`effort: "low"`, `max_tokens: 2048`, LoCoMo instrument), verified by a 120-item blind three-family model panel (`anthropic:claude-opus-5-5`, `xai:grok-4.7`, `meta:muse-spark-1.3`; zero OpenAI and zero Google voters; `kappa = 0.933`, 95% CI `0.869` to `0.998`, `0%` `cant_tell` drops, `0` failed votes; **checked by a model panel, not people**).

- **We learned that with session titles and content-derived dates preserved (`--date-repack`), single-shot `gbrain v0.60.829.0` matches or edges paste on temporal questions and sits `2.5` percentage points behind pasting the whole conversation overall (95% CI `-6.3` to `+0.9` pp, `p = 0.3125`; no preregistered equivalence margin).** Pooled across all three active readers (`600` paired questions across 10 conversations), `gbrain-v060829-date-repack` scores `83.0%` (`498/600`) against `85.5%` (`513/600`) for `whole-conversation-paste` (**-2.5 pp**, conversation-clustered 95% CI `-6.3` to `+0.9` pp, exact 10-cluster sign-flip `p = 0.3125`, exact McNemar `p = 0.0817`; 7 gbrain conversation wins, 11 ties, 12 paste wins across 30 reader-conversation pairs). Across all 32 temporal questions, `gbrain` matches or edges paste on every model: `96.9%` vs `93.8%` on Opus 5.5, `93.8%` vs `93.8%` on Gemini 4 Neon, and `90.6%` vs `87.5%` on `particle-1` (pooled temporal answer accuracy `93.8%` vs `91.7%`, 2 gbrain-only wins vs 0 paste-only wins), compared with `15.6%` to `28.1%` in the separate December 5 `v0.60.806.0` run whose adapter dropped dates. **You should always preserve session titles and content-derived dates when packing retrieved conversation chunks.**
- **We learned that `multi-hop` questions account for nearly all of the remaining pooled deficit (`-14.6` pp, 14 of 15 net pooled misses).** On `single-hop`, `temporal`, and `adversarial` questions, single-shot `gbrain v0.60.829.0` (`limit = 40`, 8,000-token native budget) achieves `100.0%` ranked `recall_all@10` on `single-hop` (`32/32`) and `temporal` (`32/32`), and readers stay within 1 to 2 pp of paste (`95.8%` vs `96.9%` single-hop; `93.8%` vs `91.7%` temporal; `85.2%` vs `83.8%` adversarial). On `multi-hop` (`32` questions), pooled accuracy trails by `-14.6` pp (`65.6%` vs `80.2%`, 6 gbrain-only vs 20 paste-only, McNemar `p = 0.0094`); separately, ranked single-shot `recall_all@10` is `65.6%` (`21/32`, `recall_all@5 = 50.0%`, `recall_any@10 = 96.9%`), though packing draws from up to 40 retrieved hits and Opus reaches `71.9%` on `multi-hop`, so top-10 ranked recall is not a hard per-prompt ceiling. `open-domain` trails modestly (`71.9%` vs `77.1%`, ranked `recall_all@10 = 76.7%`). **You should use whole-conversation paste or multi-turn agent retrieval when multi-hop accuracy across short histories matters more than prompt size.**
- **We learned that unit cost per correct answer splits by provider caching behavior.** On Anthropic (`claude-opus-5-5`), warm prefix caching covers `94.9%` of pasted input tokens across 20 questions per conversation, making `whole-conversation-paste` `1.73x` cheaper per correct answer than single-shot `gbrain` (`$0.0291` vs `$0.0503` reader-only / `$0.0508` end-to-end). On `gemini-4-neon` (`38.2%` paste cache read share) and `particle-1` (`71.7%` paste cache read share), single-shot `gbrain` is cheaper per correct answer than paste (`$0.0416` reader / `$0.0420` e2e vs `$0.0710` paste on Neon, `1.71x` cheaper reader-only; `$0.0033` reader / `$0.0038` e2e vs `$0.0041` paste on `particle-1`, `1.25x` cheaper reader-only and `1.08x` end-to-end). **You should paste short ~20K to 38K token histories when warm provider caching favors paste (as on Anthropic Opus), and use date-preserving `gbrain` retrieval where histories grow past a cheap cache window or on providers with lower paste cache reuse.**

## Table 1: primary models, accuracy, and cost per correct answer

All `1,200` counted reader calls (`200` questions x `2` arms x `3` readers) and all `1,200` `openai:gpt-6.2-astra` judge calls completed with `0` safety-filter stops, `0` reader errors, `0` `does_not_fit` rows, and `0` judge errors. First rows pair the primary models `claude-opus-5-5` and `particle-1` per repository policy, followed by `gemini-4-neon`. End-to-end cost adds `$0.000387` per question for `gbrain` retrieval (OpenAI `text-embedding-3-large` + Voyage `rerank-3-lite`) across the `200` questions.

| Reader | Judge | `gbrain-v060829-date-repack` accuracy | `whole-conversation-paste` accuracy | Paired delta (95% CI) | Exact sign-flip `p` (McNemar `p`) | `gbrain` $/correct (reader / e2e) | Paste $/correct | Safety stops |
|---|---|---|---|---|---|---|---|---|
| **`anthropic:claude-opus-5-5`** | `openai:gpt-6.2-astra` | **87.5%** (175/200) | 89.5% (179/200) | -2.0 pp (-6.8 to +2.6) | 0.5625 (0.4545; 6 vs 10) | **$0.0503** / $0.0508 | **$0.0291** | 0 / 0 |
| **`particle:particle-1`** | `openai:gpt-6.2-astra` | **73.5%** (147/200) | 76.5% (153/200) | -3.0 pp (-8.3 to +2.3) | 0.4063 (0.4177; 16 vs 22) | **$0.0033** / $0.0038 | $0.0041 | 0 / 0 |
| `gemini:gemini-4-neon` | `openai:gpt-6.2-astra` | **88.0%** (176/200) | 90.5% (181/200) | -2.5 pp (-6.0 to +0.9) | 0.3125 (0.2266; 3 vs 8) | **$0.0416** / $0.0420 | $0.0710 | 0 / 0 |
| **Pooled (3 readers, 600 pairs)** | `openai:gpt-6.2-astra` | **83.0%** (498/600) | **85.5%** (513/600) | **-2.5 pp (-6.3 to +0.9)** | **0.3125** (0.0817; 25 vs 40) | - | - | 0 / 0 |

Reader gaps on the `gbrain-v060829-date-repack` arm: `particle-1` scores `14.0` pp below `claude-opus-5-5` (conversation-clustered 95% CI `-19.5` to `-9.0` pp, exact sign-flip `p = 0.0020`) at `15.3x` lower reader cost per correct answer (`$0.0033` vs `$0.0503`; `13.3x` lower end-to-end). On `whole-conversation-paste`, `particle-1` scores `13.0` pp below `claude-opus-5-5` (95% CI `-16.8` to `-9.3` pp, `p = 0.0020`). `gemini-4-neon` and `claude-opus-5-5` are virtually tied on `gbrain` (`+0.5` pp, 95% CI `-3.1` to `+4.5` pp, `p = 1.0000`).

## Per-category accuracy and retrieval fidelity

`gbrain v0.60.829.0` ingested all 10 conversations in chronological session-date order with `0` deferred embedding pages and `200/200` reranked queries (`0` missing rerank scores). Across all `200` packed native prompts (`7,961.8` avg tokens vs `32,836` avg paste tokens, range `19,814` to `37,679`), **`1,991` of `1,991` (`100.0%`) packed chunks** carried both `[valid YYYY-MM-DD to present]` and `[Conversation on <ISO>]` title headers (`200/200` prompts), up from `0` of `2,115` dated chunks in the pre-fix `v0.60.806.0` run.

| Category (n) | `gbrain` `recall_all@5` / `@10` | Opus 5.5 (`gbrain` vs paste) | `particle-1` (`gbrain` vs paste) | Gemini 4 Neon (`gbrain` vs paste) | Pooled delta (gbrain-only vs paste-only) |
|---|---|---|---|---|---|
| `temporal` (32) | 93.8% / **100.0%** | **96.9%** vs 93.8% | **90.6%** vs 87.5% | **93.8%** vs 93.8% | **+2.1 pp** (2 vs 0, McNemar `p = 0.500`) |
| `single-hop` (32) | **100.0%** / **100.0%** | 96.9% vs 100.0% | 90.6% vs 90.6% | **100.0%** vs 100.0% | -1.0 pp (2 vs 3, `p = 1.000`) |
| `adversarial` (72) | n/a (abstention) | **91.7%** vs 90.3% | **69.4%** vs 66.7% | **94.4%** vs 94.4% | +1.4 pp (13 vs 10, `p = 0.678`) |
| `open-domain` (32; 30 w/ gold) | 66.7% / 76.7% | 75.0% vs 81.3% | 65.6% vs 71.9% | 75.0% vs 78.1% | -5.2 pp (2 vs 7, `p = 0.180`) |
| `multi-hop` (32) | 50.0% / **65.6%** | 71.9% vs 81.3% | 56.3% vs 78.1% | 68.8% vs 81.3% | **-14.6 pp** (6 vs 20, `p = 0.0094`) |
| **Overall** (200; 126 w/ gold) | 77.8% / 85.7% | 87.5% vs 89.5% | 73.5% vs 76.5% | 88.0% vs 90.5% | -2.5 pp (25 vs 40, `p = 0.0817`) |

The category split explains both the recovery and the residual gap cleanly:
- **Temporal collapse closed:** On `v0.60.806.0` (adapter without `--date-repack`), readers scored `28.1%` (Opus), `21.9%` (Neon), and `15.6%` (`particle-1`) on these exact 32 temporal questions despite `100.0%` `recall_all@10`. Restoring the `title` and `effective_date` fields already returned by `gbrain` lifts temporal accuracy to `96.9%`, `93.8%`, and `90.6%`, matching or slightly edging whole-conversation paste on all three readers.
- **Residual multi-hop gap:** `multi-hop` questions account for `14` of the `15` net pooled misses between `gbrain` (`498/600`) and paste (`513/600`). Separately from answer accuracy, ranked top-10 retrieval hits `96.9%` `recall_any@10` (`31/32`) and `65.6%` `recall_all@10` (`21/32`); because packing draws from up to 40 ranked hits and Opus scores `71.9%`, ranked `recall_all@10` indicates weaker top-10 multi-session ranking rather than proving every missed answer lacked evidence in the packed prompt.
- **Adversarial abstention:** Across the 72 unanswerable adversarial questions, `gbrain` slightly outperforms paste on Opus (`91.7%` vs `90.3%`) and `particle-1` (`69.4%` vs `66.7%`) and ties on Neon (`94.4%` vs `94.4%`).

## Prefix caching and reader token breakdown

Conversations average `20` questions each (range `10` to `27`), processed sequentially per conversation inside each arm so warm prompt caches apply to repeated conversation prefixes on `whole-conversation-paste`.

| Reader | Arm | Input tokens | Cache read tokens | Cache write tokens | Output tokens | Paste cache read share | $/correct (reader) | $/correct (e2e) |
|---|---|---|---|---|---|---|---|---|
| `anthropic:claude-opus-5-5` | `gbrain-v060829-date-repack` | 1,639,042 | 0 | 0 | 112,635 | 0.0% | $0.0503 | $0.0508 |
| `anthropic:claude-opus-5-5` | `whole-conversation-paste` | 11,190 | 6,469,665 | 333,039 | 110,111 | 94.9% | **$0.0291** | **$0.0291** |
| `particle:particle-1` | `gbrain-v060829-date-repack` | 1,115,165 | 11,264 | 0 | 203,102 | 1.0% | **$0.0033** | **$0.0038** |
| `particle:particle-1` | `whole-conversation-paste` | 1,274,481 | 3,230,208 | 0 | 213,138 | 71.7% | $0.0041 | $0.0041 |
| `gemini:gemini-4-neon` | `gbrain-v060829-date-repack` | 1,151,550 | 34,714 | 0 | 257,031 | 2.9% | **$0.0416** | **$0.0420** |
| `gemini:gemini-4-neon` | `whole-conversation-paste` | 2,832,149 | 1,749,525 | 0 | 273,409 | 38.2% | $0.0710 | $0.0710 |

## Blind three-family judge panel check

Per the preregistration, `openai:gpt-6.2-astra` graded all three active readers (zero same-family judging) and was verified on `120` stratified items (fixed seed `20261209`, `60` per arm across all three readers and `60 yes` / `60 no` judge verdicts), bound by SHA-256 to the complete 1,200-judgment pool (`judgment_pool_sha256`: `1a21ba4c3ea17a3fa23495a741745c87573eee1d682edd84e1ee0b73908400a9`). Both OpenAI (judge's family) and Google (keeping Google voters off `gemini-4-neon` rows) were excluded; the panel seated `anthropic:claude-opus-5-5` (direct API), `xai:grok-4.7` (isolated blind chunks), and `meta:muse-spark-1.3` (isolated blind chunks) at equal weight `1.0` per family (**checked by a model panel, not people**).

| Judge | Panel voters (3 families) | Decided / Drawn | `cant_tell` drops | Failed votes | Agreement (`po`) | Cohen's `kappa` (95% CI) | `gbrain` arm agree / FP / FN | Paste arm agree / FP / FN | Gate |
|---|---|---|---|---|---|---|---|---|---|
| `openai:gpt-6.2-astra` | `claude-opus-5-5`, `grok-4.7`, `muse-spark-1.3` | 120 / 120 | 0 (0.0%) | 0 / 0 / 0 | 96.7% (116/120) | **0.933** (0.869 to 0.998) | 58/60 (96.7%) · FP 1/30 (3.3%) · FN 1/30 (3.3%) | 58/60 (96.7%) · FP 0/28 (0.0%) · FN 2/32 (6.3%) | **PASS** |

Per-arm agreement is identical (`58/60 = 96.7%` on both arms) with negligible, balanced disagreement (1 FP and 1 FN on `gbrain`; 0 FP and 2 FN on paste).

## Relation to superseded v0.60.806.0 Row 6

The earlier December 5 Row 6 run ([2026-12-05-readme-refresh-v060806-locomo.md](2026-12-05-readme-refresh-v060806-locomo.md)) measured the same 200 LoCoMo10 questions on `gbrain v0.60.806.0` through the pre-fix shootout adapter, which dropped `SearchResult.title` and `effective_date` before packing (`0/2,115` dated chunks). In that earlier run, `gbrain` trailed paste by `-15.0` to `-18.0` pp per reader (`-15.9` pp across its four-reader pool including `gpt-6.2-sol`; `-16.0` pp across the three readers carried into this refresh), with `66.7%` to `76.7%` of each reader's gap occurring on temporal questions (`15.6%` to `28.1%` temporal answer accuracy; an observational decomposition rather than a causal estimate). This separate December 10 refresh also updates the pinned `gbrain` build (`v0.60.829.0`), drops `openai:gpt-6.2-sol` per the 2026-12-06 active frontier roster policy, and standardizes on `openai:gpt-6.2-astra` judging across all three readers, with no same-build date-off arm. It replaces README Row 6 with the counted `v0.60.829.0` `--date-repack` scoreboard and preserves the superseded `v0.60.806.0` row in [docs/results-archive.md](../results-archive.md) noting the earlier adapter date drop.

## Methods and protocol notes

- **Corpus and sample:** LoCoMo10 (`locomo10.json`, SHA-256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, 10 conversations, 200 stratified questions under seed `q1-locomo`: 32 single-hop, 32 multi-hop, 32 temporal, 32 open-domain, 72 adversarial).
- **Pre-flight and 10-Q pilots:** Passed keyless planted-bug selftest, one-call live API key preflight (usage-priced probes, canonical SQLite ledger bound in `preflight-receipt.json`), fresh empty output directory check, and 10-question stratified per-arm pilots on `conv-42` (`0` deferred embeddings, `10/10` reranked, `10/10` date/title headers, `60/60` scored answers with `0` `does_not_fit` or errors, `60/60` scored judgments: Opus `8/10` vs `8/10`, Neon `7/10` vs `8/10`, `particle-1` `6/10` vs `6/10`).
- **Statistical methods:** Conversation-clustered paired deltas across the 10 LoCoMo10 conversations with 10,000 bootstrap draws for 95% CIs, exact two-sided 10-cluster sign-flip `p`-values, and exact two-sided McNemar `p`-values on discordant pairs. Note that `judgment_pool_sha256` hashes full answer text and `context_sha256` from the run directory alongside the published judgment verdicts, so reproducing that digest requires the full run directory rather than the compact public records alone.
- **Limitations:** LoCoMo10 conversations fit comfortably inside every tested model's context window (`19.8K` to `37.7K` tokens), so this benchmark tests short-history single-shot retrieval rather than multi-million-token scale (covered by BEAM-1M and BEAM-10M). Multi-hop questions still show a `-14.6` pp accuracy deficit alongside `65.6%` ranked `recall_all@10`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
