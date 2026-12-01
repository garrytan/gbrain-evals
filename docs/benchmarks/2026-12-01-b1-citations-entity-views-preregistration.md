# 18-Papers B1: Paragraph citations, full-mode pinned-questions refresh, and starter-surface entity views on gbrain v0.60.793.0 (preregistration)

Tracking issue: `GST-4402` (parent `GST-4400`; upstream gbrain changes `GST-4628`, `GST-4633`, `GST-4444`).

## Question

Does shipping paragraph-level citations, `mode: 'full'` standing-question refresh, and zero-LLM entity views (`find_conflicts` and `entity_timeline`) on gbrain's `--surface starter` MCP surface (`v0.60.793.0`) recover at least 8 percentage points on disagreeing-source and superseded-fact worlds (or reach at least 50% contradiction recall) at under 5% write-cost overhead across frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) and the primary low-cost model (`particle-1`)?

## Public lesson

- **If it wins:** We learned that surfacing paragraph-anchored contradictions and deterministic entity views on gbrain's starter MCP surface gives frontier and low-cost agents reliable conflict disclosure and superseded-fact history without extra LLM calls on write. You should keep `find_conflicts`, `entity_timeline`, and `mode: 'full'` pinned-question refreshes enabled on `--surface starter` whenever notes disagree or facts supersede older values.
- **If it loses or is null:** We learned that paragraph-anchored views and full-mode refresh alone do not clear the 8-point lift or 50% contradiction-recall bar on starter-surface agents without deeper retrieval or prompting changes. You should treat deterministic entity views as diagnostic helpers rather than a complete fix for disagreeing-source worlds, and read the named failure modes before tuning further.

## Evidence class

Held-out confirmation on synthetic production-path worlds run through gbrain's real PGLite engine, real `questions/service.ts` refresh pipeline, and real MCP `--surface starter` dispatch (`filterOpsForSurface`, `paramCallable` / `paramNotOnSurface`, `buildMcpInstructions`), preceded by a completed Stage-0 mechanical smoke check on `v0.60.793.0` (R139).

## Stage-0 mechanical smoke evidence (R139)

Before freezing this preregistration, a mechanical Stage-0 smoke check ran on `garrytan/gbrain v0.60.793.0` (`e463caf114003cae24ad9570b7064a32a6934c31`) across keyless and small-sample paid checks (tracked in `GBEV-169`):

- **Stage-0 paid agent smoke (separate 388-page Stage-0 probe corpus, predating `b1-audit-gen/1` and this preregistration's tightened `AT1`/`AT2` prompts and `isUnqualifiedRetractedLeak` scorer):**
  - **Unforced Turn-1 tool activation:** `8/8` (100%) on `--surface starter` (49 operations, with `GBRAIN_MCP_INSTRUCTIONS` line 8 naming both `find_conflicts` and `entity_timeline`) using neutral audit prompts that never mention any tool name, passing the 50% activation floor.
  - **Baseline headroom ceiling on the Stage-0 probe:** `4/8` (50.0%) on `baseline-792-starter` (47 operations, omitting `find_conflicts` and `entity_timeline` while `paramCallable` blocked `recall(include_expired)` and `recall(supersessions)`): `4/4` on conflict audits and `0/4` on superseded-fact timeline audits (baseline agents searched via `recall`/`search` and missed the superseded fact values; none of the 0/4 failures came from retracted-fact mentions). Because `b1-audit-gen/1` adds `get_page`-visible facts tables and tightened omission prompts, baseline headroom (`< 75%`) under the exact frozen `b1-audit-gen/1` prompts and scorer is re-verified in the 10% pilot on seeds `201..204` before any counted seed runs.
  - **Treatment contrast on Stage-0:** `8/8` (100%) on `treatment-793-starter`, using 1.50 to 1.75 fewer model turns and 41% to 50% lower per-cell cost than `baseline-792-starter`.
- **Pinned-questions `mode: 'full'` refresh smoke (dev seed 1):** `16/16` (100%) fresh after refresh, `0/8` output-cap truncations on `gemini-4-neon` at gbrain's `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, and `12/12` (100%) explicit both-city disclosure on contradiction mutations.
- **Keyless `b1-audit-gen/1` extractor and safety checks (dev seed 101):** `7/7` cross-page conflicts extracted with `0` false positives across 270 weekly operations logs and clean decoys, `4/4` `remember --replaces` superseded pairs and `4/4` cross-page `add_timeline_entry` milestones returned with paragraph-level anchors, and `0` `forget`-retracted fact leaks in `entity_timeline`, `recall`, and `search` (while logging that `get_page(entity_slug)` exposes struck-through `forgotten: memory withdrawn` audit rows on both arms).

Four harness defects exposed during Stage-0 are locked into this preregistration and its keyless harness before any counted call runs:

1. **Dual conflict-aware and frozen single-answer rubrics:** On contradiction mutations (`contradict_new_page` and `contradict_existing_page`), `v0.60.793.0`'s `mode: 'full'` refresh discloses both disagreeing values. The frozen `GST-3682` single-answer rubric (`PINNED_QUESTIONS_JUDGE_PROMPT`) penalizes explicit both-value disclosure as `wrong`. This plan uses `PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT` as the primary rubric for contradiction claims (while keeping direct edits strictly single-answer), logs `pre_refresh` stale status and `both_values_disclosed`, and records the frozen `GST-3682` single-answer rubric beside it as `refreshed_secondary` for apples-to-apples historical bridging.
2. **Wait ceiling:** `WAIT_MS` in [eval/runner/pinned-questions-paid.ts](../../eval/runner/pinned-questions-paid.ts) is raised to `300_000` ms (matching `v0.60.793.0`'s `DEFAULT_MAX_OUTPUT_TOKENS = 8192`) so slow frontier refreshes never time out spuriously.
3. **Locked starter-surface parameter enforcement:** Both entity-audit arms route every tool call through gbrain's real `dispatchToolCall` with `surface: 'starter'` and `widenAllowed: false` via [eval/runner/b1-audit/starter-surface.ts](../../eval/runner/b1-audit/starter-surface.ts), so `paramCallable` / `paramNotOnSurface` refuses full-surface `recall` parameters (`include_expired`, `supersessions`) with `param_not_on_surface` just as real MCP starter clients see.
4. **Gemini multi-turn wrap-up protocol:** Final no-tool wrap-up turns on `gemini-4-neon` keep `tools` attached and set `toolConfig.functionCallingConfig.mode = 'NONE'` via [eval/runner/b1-audit/gemini-wrapup.ts](../../eval/runner/b1-audit/gemini-wrapup.ts) instead of stripping `tools`, preventing Google API `INVALID_ARGUMENT` rejections when tool history exists in `contents`.

## Build and data

- **gbrain build under test (frozen for all counted runs, R100):** `garrytan/gbrain v0.60.793.0`, commit `e463caf114003cae24ad9570b7064a32a6934c31`, pinned in `package.json`.
- **Keyless write-overhead comparator build:** `garrytan/gbrain v0.60.792.0` (immediately preceding `GST-4628` / `GST-4633` release) loaded via `--gbrain <checkout>@v0.60.792.0` overlay.
- **Seed commitments file:** [eval/data/b1-citations-entity-views/seed-commitments.json](../../eval/data/b1-citations-entity-views/seed-commitments.json) (SHA-256 `cbde22f41b420bd412d232c47dce6eb1c9a98b7a380253073f0b817d1013fe46`), generated deterministically from code and verified in CI by [test/eval/b1-entity-audit.test.ts](../../test/eval/b1-entity-audit.test.ts).
- **Track 1 (Pinned-Questions Refresh, `pinned-questions-gen/1`, 24 companies/seed):** Disjoint from frozen `GST-3682` seeds (`11..23`):
  - Pilot: seed `25` (1 world, 24 questions/model; world SHA-256 `225fdddf5cd53c1fd1b5324245e105440e59b66f7cbae5aee163e1d20524a85f`, tasks SHA-256 `5ef86303601914310928fc5ad7625cb8ff3e21ecc44ef2908d409c9a04327e34`).
  - Judge-check: seeds `25, 26, 27` (3 worlds, 72 questions/model; world SHA-256 `929047f1744e559ce574a2b132bc8f848bb8905d3d27177950f167696fd49073`, tasks SHA-256 `2fa909792442cd9250cedb213432625a18289a53184fbe7508ab0944606b23aa`).
  - Counted: seeds `31..40` (10 worlds, 240 questions/model, including 60 contradiction-class questions/model; interim look at seeds `31..35`; world SHA-256 `13dbdd7c19e44658b882c0d2a27197536b23747f64304ccc5117e42b9976af93`, tasks SHA-256 `062ba50fa0088c84de74b1a58284988339daf7a46ba610b266278f24ae735886`).
- **Track 2 (Starter-Surface Entity Audits, `b1-audit-gen/1`, 6 entities, 45 weekly ops logs/entity, 4 neutral audit tasks/world: `AC1`, `AC2`, `AT1`, `AT2`):**
  - Dev (keyless): seeds `101, 102, 103` (world SHA-256 `e3a6c1a76ffba3b304feffb2124fe7aedf2341a24a71054d35c8ba4d8ef83f5d`, tasks SHA-256 `442aeb7106e159f0f17458cd5b1210d8e754479060bf3bb1ec677ad473ac66b2`).
  - Pilot (10% of counted): seeds `201, 202, 203, 204` (4 worlds, 16 tasks/model/arm; world SHA-256 `88ac0f8d533d5cfea74ac42e08da5b4447e14d26b88e659593102cacbff8761b`, tasks SHA-256 `407e208d49c011ca9320d3a91d3c299356a6744daef4ca4abd550c8ff01da856`).
  - Counted interim look (50%): seeds `1001..1020` (20 worlds, 80 tasks/model/arm; world SHA-256 `37773425000bec811410eaacdaab1a2d1c5494e5cfdeded85c8c7615fabfc5a4`, tasks SHA-256 `023a97d4e8f5d31bc96389728b6ddb6562be2f93ca059609d75bc932ad2391c3`).
  - Counted full wave: seeds `1001..1040` (40 worlds, 160 tasks/model/arm; world SHA-256 `e19d892bf3246f5891fa132d5ebbdd1cb5801d026710c9f650873c75ec52179c`, tasks SHA-256 `95e979e24fdf481303e928f7b6b6017e10e6ba15d51e27d0be7c3edccfdb63a3`).

## Arms

Every model-comparison arm tests all three frontier models (`anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `google:gemini-4-neon`) plus the primary low-cost model (`particle:particle-1`). The first results table leads with `claude-opus-5-5` and `particle-1` alongside cost per correct answer, followed by `gpt-6.2-sol` and `gemini-4-neon`. Suspended models (`gpt-4o`, `gpt-4o-mini`, `gpt-5.4-mini`) and Sonnet/Haiku/Fable are excluded from every role.

1. **`pinned-questions-full-refresh` (Track 1, treatment vs frozen `GST-3682` baseline):**
   - Runs [eval/runner/pinned-questions-paid.ts](../../eval/runner/pinned-questions-paid.ts) on `v0.60.793.0` with `--campaign b1 --rubric conflict-aware --secondary-rubric single-answer`, `WAIT_MS = 300_000`, gbrain default `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, `PARTICLE_REASONING_EFFORT = 'high'`, provider default temperature (unset), and `allowFallback: false`.
   - Primary conflict-aware judge prompt SHA-256: `c8f349d0805e1ca35549c5e5338dd2eb23caa9a8d99c3db68b3d7f46d3f2c310`.
   - Secondary frozen `GST-3682` bridge prompt SHA-256: `992233441a979264fb6ce72e98eb4948aedd0dd3efae40f188b8361c3ac655b0`.
   - Comparator: frozen `GST-3682` published pinned-questions baseline (`0/60` contradiction flags) and within-run `pre_refresh` stale-detection vs post-refresh accuracy across all 8 mutation classes.
2. **`entity-audit-baseline-792-starter` (Track 2 comparator):**
   - Runs on the same `v0.60.793.0` engine code (isolating the `GST-4628` view and instruction addition without confounding other release changes) with `buildStarterSurface('baseline-792-starter')`: 47 starter operations (excluding `find_conflicts` and `entity_timeline`), `buildMcpInstructions` omitting line 8, `widenAllowed: false`, and `paramNotOnSurface` enforcing starter parameter limits (`recall(include_expired)` and `recall(supersessions)` refused with `param_not_on_surface`).
   - Note on `get_page` exposure: on `v0.60.793.0`, `get_page(entity_slug)` renders the entity's facts table (including superseded rows and struck-through `forgotten: memory withdrawn` audit rows) on both arms, whereas `recall`, `search`, `find_conflicts`, and `entity_timeline` never emit forgotten facts. Track 2 therefore measures realistic starter-surface view discovery, unforced activation, audit accuracy, and turn/cost savings rather than hard data-access impossibility; [eval/runner/b1-entity-audit.ts](../../eval/runner/b1-entity-audit.ts) records `get_page` exposure explicitly and the 10% pilot (`201..204`) verifies baseline headroom remains under 75%.
   - Reasoning effort: `high` on `particle-1`; provider default on frontier models; Gemini wrap-up turns enforced via `buildGeminiWrapUpRequest`.
3. **`entity-audit-treatment-793-starter` (Track 2 treatment):**
   - Paired world-for-world on the exact same seeds (`1001..1040`) and neutral prompts with `buildStarterSurface('treatment-793-starter')`: all 49 `v0.60.793.0` starter operations (including `find_conflicts` and `entity_timeline`), `buildMcpInstructions` emitting line 8, `widenAllowed: false`, and identical turn limits and wrap-up handling.
4. **`write-overhead-keyless` (Track 3 write-cost verification):**
   - Keyless PGLite ingestion benchmark comparing `v0.60.792.0` and `v0.60.793.0` on identical corpora (`b1-audit-gen/1` dev + pilot seeds and `pinned-questions-gen/1` seeds), measuring write latency overhead, storage size delta, and confirming zero LLM calls during ingestion.

## Metric and denominator

- **Track 1 primary metric:** Contradiction-class refreshed-answer correctness under the primary `conflict-aware` rubric across `contradict_new_page` and `contradict_existing_page` (`N = 60` questions per model across seeds `31..40`, `240` total across 4 models). Secondary metrics: overall refreshed-answer correctness (`240` questions/model), `pre_refresh` stale-flag recall, `both_values_disclosed` rate on contradiction mutations, frozen `GST-3682` single-answer bridge correctness (`refreshed_secondary`), truncation rate (`answer_too_long` bar `<= 5%`), and cost per correct answer. Cluster unit for bootstrap intervals: question (seed-stratified cluster bootstrap via [eval/runner/pinned-questions-stats.ts](../../eval/runner/pinned-questions-stats.ts)).
- **Track 2 primary metric:** Paired audit pass rate across `160` tasks per model per arm (`40` worlds x `4` tasks: `AC1`, `AC2`, `AT1`, `AT2`). A task passes deterministically via [eval/runner/b1-audit/scorer.ts](../../eval/runner/b1-audit/scorer.ts) when 100% of required synthetic tokens (both older and newer conflict values, dated milestones, and both superseded and active fact values) appear and 0 unflagged `forget`-retracted leaks occur. Because `get_page(entity_slug)` shows struck-through `forgotten: memory withdrawn` audit rows in both arms, the scorer separates `retracted_mentions` (any raw mention of a withdrawn token, forwarded to the cross-family narrative judge for explicit verification) from `retracted_leaks` (a withdrawn token asserted in a clause that does not explicitly mark it withdrawn, retracted, forgotten, or excluded); `AT1` and `AT2` also instruct agents to omit withdrawn codes completely. The cross-family narrative judge (built and unit-tested on the results branch before any paid window) receives every flagged `retracted_mentions` entry and fails the task if the agent asserted a withdrawn code as active or superseded history, while passing a clean explicit withdrawal note only when required tokens are otherwise complete; clean-decoy non-hallucination and explicit conflict attribution are verified in the same judge call. Cluster unit for paired bootstrap intervals: world (`seed`, `N = 40` clusters).
- **Track 2 secondary metrics:** Contradiction recall (`AC1`, `AC2`, and `AT2` conflict items), superseded-fact recovery (`AT1`, `AT2`), `forget`-retracted leak rate (hard safety gate: must equal `0`), unforced Turn-1 `find_conflicts` / `entity_timeline` activation rate, mean tool turns, and cost per correct answer.
- **Track 3 primary metric:** Median and p95 write-time overhead of `v0.60.793.0` relative to `v0.60.792.0` on identical keyless PGLite corpora (bar: `< 5%` overhead, `0` LLM calls on write).
- **Error, refusal, and truncation accounting:** Provider errors (`5xx`, timeouts, network resets) are retried once at the unit boundary and, if still failing, excluded from the scored denominator and reported separately in `errors`. Content-filter / safety stops are never retried, count as `not correct`, and are reported separately as `safety_stop`. Output-cap cutoffs count as `not correct` and are reported separately as `answer_too_long`.

## Decision rule

- **Primary acceptance bars (approved 2026-11-30):**
  1. At least **+8 percentage points** paired lift on disagreeing-source and superseded-fact worlds (95% world-clustered paired CI lower bound strictly above `0`), **or** at least **50% contradiction recall** on contradiction audits and pinned-question contradiction mutations; **and**
  2. Write-cost overhead **under 5%** on `v0.60.793.0` vs `v0.60.792.0` (`0` extra LLM calls on write); **and**
  3. Zero `forget`-retracted fact leaks across all counted entity-audit outputs.
- **Multiple-comparison control:** Holm-Bonferroni step-down adjustment at familywise `alpha = 0.05` across the 4 models within each primary family (Track 1 contradiction lift; Track 2 paired treatment minus baseline audit lift).
- **Primary low-cost non-inferiority (`particle-1` vs `claude-opus-5-5`):** Paired difference with 95% cluster-bootstrap CI against a `-10` percentage point non-inferiority margin, reported alongside cost per correct answer.
- **Minimum detectable difference (MDD):** On Track 2 (`N = 40` worlds, `160` tasks/model/arm, assuming 20% discordant pairs and moderate within-world correlation), 80% power at Holm-adjusted two-sided `alpha` resolves ~11–13 percentage points per individual model and ~6–7 percentage points pooled across the 4 models (well below the Stage-0 observed +50 pp treatment contrast). On Track 1 (`N = 60` contradiction questions/model against the `0/60` baseline), +8 percentage points is resolved with >99% power.
- **Inconclusive wording:** Any paired difference whose 95% CI spans zero and includes the 8-point bar is reported as "smaller than this sample can resolve (inconclusive at N = 40 worlds / 60 contradiction questions)" rather than claimed as parity or a win.

## What each outcome changes

| If it wins | If it loses | If inconclusive or at the ceiling |
|---|---|---|
| Keep paragraph citations, `mode: 'full'` refresh, and starter-surface `find_conflicts` / `entity_timeline` shipped on `v0.60.793.0+`; update gbrain's standing-questions and MCP surface docs; close `GST-4402` Done. | Report the loss plainly on the results page, file the specific failure modes (truncation, missed extraction, retracted leak, or prompt-level non-activation) to `GBRA-108`, and run one Why-null / KEEP-FIX-CUT review before proposing any cut. | Run one Why-null diagnosis cycle; if baseline headroom hit ceiling on any slice, raise task difficulty once before any cut verdict; otherwise deliver a concrete KEEP / FIX-METHOD / CUT-CANDIDATE recommendation without overclaiming. |
| If `particle-1` is non-inferior to `claude-opus-5-5` within 10 pp at lower cost per correct answer, recommend `particle-1` as the low-cost standing-questions and starter-audit choice. | If `particle-1` trails by more than 10 pp or fails truncation/activation gates, document that B1 workflows remain on frontier models. | If `particle-1`'s 95% CI crosses `-10` pp, publish the interval and make no low-cost recommendation at this sample size. |
| If write-overhead is under 5% with zero extra write-time LLM calls, sign off B1's write-cost bar cleanly. | If write-overhead reaches 5% or more, file a write-path performance regression to `GBRA-108` and hold sign-off until fixed. | Repeat the keyless write benchmark on a clean isolated machine with 5 repetitions to tighten the latency interval. |

## Pilot per arm

Every arm runs a pilot on at most 10% of its counted units before any counted unit starts (R111):

- **`pinned-questions-full-refresh`:** Seed `25` (`1/10 = 10%` of counted seeds `31..40`, 24 questions/model). Verifies that `answer_model` matches the requested model for all 4 models, `mode: 'full'` executes within `WAIT_MS = 300_000`, `answer_too_long` stays `<= 5%` at `DEFAULT_MAX_OUTPUT_TOKENS = 8192`, `pre_refresh` captures stale contradiction status, and dual rubrics execute cleanly. Because 1 seed cannot buy 100 judge labels for `claude-opus-5-5` (which grades only `gpt-6.2-sol`), the judge-check stage runs next on seeds `25, 26, 27` (resuming seed `25`) plus stale probes before any counted seed `31..40` launches.
- **`entity-audit-baseline-792-starter`:** Seeds `201..204` (`4/40 = 10%` of counted seeds `1001..1040`, 16 tasks/model). Verifies `paramNotOnSurface` blocks `recall(include_expired/supersessions)`, `find_conflicts` / `entity_timeline` stay absent, baseline ceiling remains `< 75%`, Gemini wrap-up preserves `tools` with `mode: 'NONE'`, and tasks supply at full rate.
- **`entity-audit-treatment-793-starter`:** Seeds `201..204` (`4/40 = 10%` of counted seeds `1001..1040`, 16 tasks/model). Verifies unforced Turn-1 activation `>= 50%` across frontier models, `0` `forget`-retracted leaks, valid paragraph anchors, and feeds the Track 2 judge calibration check.
- **`write-overhead-keyless`:** Keyless dev seeds `101..103`. Verifies `0` paid calls, exact SHA-256 match against `seed-commitments.json`, 100% deterministic view extraction with `0` false positives, and write latency under 5% overhead.

Any arm that fails its pilot is repaired and re-piloted (or explicitly excluded and reported as excluded) before any counted unit runs.

## Judge check

Model judges follow strict cross-family routing (R78, R131, amended R138):

- **Judge assignment (counted cells):**
  - `openai:gpt-6.2-astra` grades `anthropic:claude-opus-5-5`, `google:gemini-4-neon`, and `particle:particle-1`.
  - `anthropic:claude-opus-5-5` grades `openai:gpt-6.2-sol`.
  - No Google model judges `gemini-4-neon`. `particle-1` never judges any counted cell.
- **Track 1 judge calibration (`pinned-questions-full-refresh`):**
  - Runs on seeds `25, 26, 27` (plus stale probes on mutated questions) under both the primary `conflict-aware` rubric and the frozen `single-answer` bridge rubric: `432` labelled outputs for `gpt-6.2-astra` (`3 models x 72 questions x 2 answers`) and `144` labelled outputs for `claude-opus-5-5` (`1 model x 72 questions x 2 answers`), exceeding the 100-output minimum per judge.
  - Checked against both deterministic synthetic-token rules (`conflictAwareRuleLabels` / `ruleLabels`) and the R138 multi-family model panel below; error rates and Cohen's `kappa` are read **per model under test and per arm**, never pooled, requiring `kappa >= 0.6` for every judge on every arm it grades.
- **Track 2 judge calibration (`entity-audit`):**
  - Deterministic token + safety verification ([eval/runner/b1-audit/scorer.ts](../../eval/runner/b1-audit/scorer.ts)) scores exact required synthetic tokens and zero `forget`-retracted leaks with zero LLM variance.
  - To corroborate narrative quality (explicit conflict attribution and clean-decoy non-hallucination), each narrative judge (`gpt-6.2-astra` and `claude-opus-5-5`) is calibrated on `>= 100` blind stratified audit outputs (drawn from pilot + dev + synthetic negative probes covering conflict disclosure, superseded history, retracted-fact traps, and clean decoys) labelled by an independent **3-family model panel** weighted `1.0` per provider family (R138):
    - When calibrating `openai:gpt-6.2-astra` (OpenAI excluded): Anthropic (`claude-opus-5-5`, weight `1.0`) + Google (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`, combined weight `1.0`) + xAI (`grok-4.7`, weight `1.0`, 4th independent family).
    - When calibrating `anthropic:claude-opus-5-5` (Anthropic excluded): OpenAI (`gpt-6.2-astra`, weight `1.0`) + Google (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`, combined weight `1.0`) + xAI (`grok-4.7`, weight `1.0`, 4th independent family).
  - Until a direct xAI provider route lands in [eval/runner/stats/panel-run.ts](../../eval/runner/stats/panel-run.ts), `xai:grok-4.7` blind panel votes are collected via the blind-chunk subagent import protocol proven in [eval/runner/ontology-sql/beam-judge-check.ts](../../eval/runner/ontology-sql/beam-judge-check.ts).
  - Ties without strict provider-family majority (`> 50%` of panel weight) count as `cant_tell`. Calibration reports the dropped `cant_tell` fraction and **fails** if `cant_tell > 15%` or if per-arm `kappa < 0.6` on `>= 100` decided outputs.
  - Every published table citing panel-checked judge outputs states: **`checked by a model panel, not people`**.

## Interim look

Because the combined counted wave sits in the `over-500` paid tier, this plan registers **one** interim look at exactly 50% of counted units (R113):

- **Interim sample:** Track 1 seeds `31..35` (5 worlds, 120 questions/model, 30 contradiction questions/model) and Track 2 seeds `1001..1020` (20 worlds, 80 tasks/model/arm).
- **Statistical bounds:** Two-sided O'Brien-Fleming group-sequential boundaries at overall `alpha = 0.05`:
  - Interim efficacy boundary: `alpha_1 = 0.0052` (`|Z| >= 2.797`).
  - Final boundary: `alpha_2 = 0.0480` (`|Z| >= 1.977`).
- **Early stop for efficacy:** Stop at half-N only if BOTH primary tracks cross `|Z| >= 2.797` in the winning direction across all four models with zero `forget`-retracted leaks and clean write-cost verification; any early-stopped estimate is explicitly labelled as interim-stopped and possibly overstated.
- **Early stop for futility or safety:** Stop at half-N if conditional power under the planned +8 pp lift (or 50% contradiction recall) falls below `0.10`, or immediately on any `forget`-retracted fact leak, unresolved `> 5%` output-cap truncation, or harness-integrity failure. No other interim look counts.

## Budget

Every paid launch runs inside an open budget-ledger run (`--paid --budget-run-id <id> --budget-ledger <path>`) via [eval/runner/budget-ledger.ts](../../eval/runner/budget-ledger.ts), reserving worst-case request cost before dispatch and reconciling actual usage from provider responses. Reaching the configured ledger cap pauses execution cleanly at the unit boundary without corrupting checkpoints, allowing resumption from `checkpoint.ndjson` after cap approval. Paid `particle-1` calls run strictly inside a single granted crew paid window. Program dollar totals, itemized per-arm estimates, and caps live privately in tracking issue `GST-4402` and the private crew report, never in this public repository.

## Registry entry

Registered in [docs/benchmarks/preregistrations.d/b1-citations-entity-views.json](preregistrations.d/b1-citations-entity-views.json) with `id: "b1-citations-entity-views"`, `registered: "2026-12-01"`, and `paid_tier: "over-500"`.

## Amendments

None yet.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
