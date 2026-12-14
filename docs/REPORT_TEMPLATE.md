---
study_id: "gbrain-evals-YYYY-MM-slug"
repo: "garrytan/gbrain-evals"
status: "draft" # draft | verified | published
preregistration: "docs/benchmarks/YYYY-MM-DD-slug-preregistration.md@<commit-sha>" # or "none"
frozen_evidence_ref: "<commit-sha-or-release-tag>"
prose_writer_model: "openai/gpt-6.3-astra" # preferred writer for research prose only; disclose exact model or blocker; never silently substitute
non_author_verifier: "<independent-verifier-id>"
reproduction_check: "offline-verified" # offline-verified | live-rerun-verified | private-evidence-noted
date: "YYYY-MM-DD"
---

# <Plain, specific study title>

> **Scope note:** This template applies **only** to significant empirical studies and research findings in
> `garrytan/gbrain-evals` (and companion evaluation repositories). **Never** impose a research report or extra
> shipping gate on routine engineering PRs. Keep private data, personal notes, sealed holdout texts, and internal
> program budgets strictly out of public files.
>
> **Frontmatter hygiene:** Never place affiliation or disclosure lines in YAML frontmatter (GitHub renders frontmatter
> as a table above the body). Put required disclosure lines only in the closing [Disclosures](#disclosures) section
> using the exact wording in [docs/disclosures.md](disclosures.md).

Settled call: <Exact decision settled by this study, e.g., ship/keep/stop/shelve/fix-method, or "none". Never include program dollar totals, budgets, or caps.>

## 1. Abstract and Plain-Language Takeaways

Open with 2 or 3 plain bullets in the form "We learned X. You should do Y." Lead with what works or the strongest
actionable lesson; state null results, losses, and primary boundary conditions plainly right after.

- **We learned <concrete finding with exact numerator/denominator and uncertainty>. You should <concrete action or decision>.**
- **We learned <main boundary condition, ceiling, or null/negative result with exact numerator/denominator>. You should <what to measure or avoid>.**

Follow with a 150-250 word structured abstract covering:

- **Question:** <One sentence stating the falsifiable question under "When does external memory beat alternatives?">
- **Design:** <Exact arms compared, including the simplest plain baseline a developer would build instead (e.g., grep+read agent, plain Postgres hybrid search, or whole-conversation paste).>
- **Results:** <Point estimate, exact numerator and denominator (`k/n`), 95% confidence interval or Holm-adjusted p-value, effect size, and unit cost per correct answer or cost ratio where part of the lesson (never program dollar totals, budgets, or caps).>
- **Verdict:** <Preregistered decision verdict, naming what saturated and what remains untested.>

## 2. Research Question and Context

- Cite prior internal studies in `garrytan/gbrain-evals` and external literature using **checked citations only**
  (exact repository commit SHA, release tag, DOI, arXiv identifier, or URL verified directly by reading the primary
  source). **Zero invented or unchecked citations.**
- Explain concretely how this study differs in task distribution, corpus scale, baseline strength, model roster, or
  evaluation controls.

## 3. Methodology

- **Experimental design:** <Paired or randomized arms, repetitions `k`, task/world count `n`, total scored trials `N`, and unit of clustering.>
- **Baselines and subjects:** <Exact model IDs, reasoning effort settings, harness versions, pinned `gbrain` release/commit, and comparator kind IDs mapped to [docs/comparison-systems.md](comparison-systems.md).>
- **Sample selection and headroom checks:** <How corpora, worlds, or splits were selected, stratification, exclusions, and any pre-run ceiling/headroom or Stage-0 checks.>
- **Preregistration vs exploratory changes:** <Link the frozen preregistration file and its exact commit SHA (following [PREREGISTRATION-TEMPLATE.md](benchmarks/PREREGISTRATION-TEMPLATE.md)). Explicitly list every amendment, every post-hoc or exploratory analysis, and every point where execution departed from the written plan.>
- **Controls, blinding, and judge calibration:** <Blinding protocol, deterministic vs LLM grading, binary YES/NO position-swapped pairwise setup (`eval/runner/stats/bineval.ts`) where applicable, cross-family isolation (no model family judging its own rows), calibration sample size `n`, Cohen's `kappa`, abstention/`cant_tell` rate, and whether calibration used human labels or a blind multi-family model panel (explicitly labeled "checked by a model panel, not people" when no humans labelled outputs).>
- **Contamination and sandbox hygiene:** <Opaque IDs / gold stripping at the adapter boundary, date/cutoff controls, custody isolation for sealed sets, and leak checks.>

## 4. Results

Separate measured facts from interpretation so a skeptical reader can audit the numbers before evaluating any proposed
explanation.

### 4.1 Observations (measured facts)

- Present the primary head-to-head table with exact numerators and denominators (`k/n`), percentages, justified
  uncertainty intervals, `pass^3` alongside `pass@1` (`eval/runner/stats/pass-k.ts`) for multi-trial reliability
  suites, latency where measured, and unit cost per correct answer or cost ratios (never program spend totals or caps).
- Report **every null result, tie, ceiling/no-room stratum, safety-filter refusal, turn-cap/context overflow, and
  infrastructure error** explicitly. Never hide skipped checks, partial cells, or failed adapters.
- For any result favoring `particle-1`, show the accuracy gap to the frontier model with its confidence interval and
  second-judge sensitivity per [docs/disclosures.md](disclosures.md).

### 4.2 Where simple retrieval saturates and what remains untested

- **Where simple baselines already saturate the task:** <Exact regimes, task slices, and scores where plain grep/read, BM25, or full-context paste already reach ceiling or match external memory.>
- **What remains untested:** <Exact arms, question slices, corpus scales, reader models, or judge checks that did not run or cannot be inferred from these data.>

## 5. Analysis and Interpretation

**Explanations (Exploratory / Unconfirmed).** Keep causal interpretations, error-mode diagnoses, and product
hypotheses strictly in this section, separate from Section 4 observations. Cite the exact question IDs, exposure
rates, or artifact paths that motivate each explanation, and label every exploratory hypothesis as unconfirmed until
tested in a follow-up run. Reconcile the finding against other regimes in `garrytan/gbrain-evals` without overclaiming
transfer.

## 6. Threats to Validity and Limitations

- **Internal, construct, and external validity:** <Internal validity (e.g., unchecked judges, resumed leases, unblinded or single-world comparisons), construct and grader validity (e.g., item fairness, rubric ambiguity), ceiling/floor effects, and external generalization limits.>
- **What remains untested:** <Explicit checklist of arms, question slices, corpus scales, reader models, or judge checks that did not run or cannot be inferred from these data.>
- **Affiliations, attribution, and model-assistance disclosure:** Disclose all relevant relationships in the closing
  [Disclosures](#disclosures) section using the exact wording in [docs/disclosures.md](disclosures.md) (public
  documents only). Responsible human and project attribution belongs to `Garry Tan / garrytan/gbrain-evals`. Disclose
  any model drafting assistance explicitly (for example: *"Research prose drafted/revised from frozen public evidence
  with openai/gpt-6.3-astra; all numbers, citations, limits, and offline reproduction commands independently verified by
  <non-author verifier>."*). **Make no claims of model authorship.**

## 7. Open Questions and Falsification Criteria

- **Open questions:**
  1. <Concrete unresolved question raised by the data.>
  2. <Second unresolved question or boundary condition.>
- **Specific falsification test and reversal criteria:**
  - **Executable test:** <Concrete dataset/task design, paired arms, sample size, and preregistered statistical test.>
  - **Numerical reversal threshold:** <Exact effect size, confidence bound, fairness/calibration gate, or cost-per-correct ratio that would falsify this report's main conclusion and reverse its recommendation.>

## 8. Reproduction Guide, Artifacts, and Independent Verification

Separate all three evidence tiers explicitly so a skeptical reader can verify every headline figure at $0 API cost and
see exactly what requires live inference or remains private.

### Tier 1: Offline verification ($0 API, no paid inference)

- **Pinned repository revision:** `<commit-sha-or-tag>`
- **Committed artifacts read:** <Exact relative paths to per-question records, receipts, manifests, and recount scripts.>
- **Exact commands:**
  ```sh
  <command-1: recompute every headline count, interval, and unit cost>
  <command-2: run automated assertions binding recount outputs to this page>
  ```
- **Expected outputs and observed runtime:** <Exact key lines/counts expected and observed wall time.>

### Tier 2: Live rerun (paid API)

- **Pinned software and dataset versions:** <Exact `gbrain` commit/tag, comparator bundle lock/capability hashes in [docs/comparison-systems.md](comparison-systems.md), model IDs, and dataset/generator revision.>
- **Required environment variables (names only, never values):** <e.g., `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `VOYAGE_API_KEY`, `PARTICLE_API_KEY`.>
- **Exact commands:** <Repository-root commands to execute a fresh run.>
- **Expected unit costs and variance:** <Unit cost per task/question/world (no program budgets or caps) and expected sources of run-to-run variance.>

### Tier 3: Private evidence (not published)

- <List any artifacts withheld from Git, such as sealed holdout worlds, private personal notes, or private human label tables, and state plainly why they remain private and what aggregates are published instead.>

### Independent non-author verification

Required before merge or publication. Must be completed by a verifier independent of both the study author and the
research-prose writer (with mandatory independent scrutiny whenever a study evaluates the prose-writer model family).

- **Non-author verifier:** <Independent reviewer/thread identifier>
- **Commit SHA verified:** `<40-char-sha>`
- **Public offline reproduction path executed:** <Exact command(s), exit code(s), and key observed output counts matching Section 4.1.>
- **Audit checklist:**
  - [ ] Every numerator, denominator, percentage, interval, p-value, and unit cost matches committed source artifacts.
  - [ ] Every internal and external citation was checked directly against its primary source (zero invented or unchecked citations).
  - [ ] Preregistered vs exploratory deviations, null/negative results, saturation limits, and untested scope are stated plainly.
  - [ ] Observations are cleanly separated from explanations, and specific falsification/reversal criteria are stated.
  - [ ] Public hygiene verified: zero program spend/caps, zero private leaks, zero disallowed comparator names outside [docs/comparison-systems.md](comparison-systems.md), exact closing [Disclosures](#disclosures) lines from [docs/disclosures.md](disclosures.md), and responsible human/project attribution with zero model authorship claims.
- **Result:** `PASS | FAIL (with blockers)`

## Changelog

### YYYY-MM-DD: Study published

Initial publication (<PR reference>).

## Disclosures

Copy only the applicable exact lines from [docs/disclosures.md](disclosures.md) (for example, the `gbrain`, `Particle`,
and `OpenAI` lines when results for those subjects are reported; models used solely as judges trigger no line).
