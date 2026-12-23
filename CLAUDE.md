# Working on gbrain-evals

This repository tests [gbrain](https://github.com/garrytan/gbrain), a memory system for agents. gbrain stores the original notes as Markdown and builds a database index for search and relationships. This repository contains the test data, comparison adapters, scoring code and published results.

The dependency in `package.json` pins the gbrain code under test. A local `bun link` overrides that installation. Record both the declared pin and the code actually loaded when they differ.

## Write for the engineer deciding whether to try gbrain

Explain why a feature could help, then show the evidence. A reader should understand the problem, the setting that changes the outcome, and the limits of the result without knowing our internal names.

Use ordinary words and concrete cases. “Find both conversations needed to compare two dates” explains more than “improve multi-session recall.” Define technical terms when they first matter. A graph is a set of stored relationships; a graph database is a way to store and query them. Do not treat a database choice as proof of better retrieval.

Be positively disposed toward the product and exact about the experiment. Show the cases where gbrain earns consideration. Explain failures as useful information about when and how to use it. Avoid claims such as “only system,” “best,” or “beats the field” unless the comparison actually establishes them.

Use short paragraphs, active verbs and plain English. No marketing slogans, em dashes or inflated vocabulary. Preserve useful technical names in code formatting so readers can find the implementation.

## Repository map

- `eval/runner/`: benchmark runners, scoring helpers and adapters.
- `eval/lanes/`: machine-readable Regression (>=95%) vs. Capability (40-70%) lane registry (`registry.json`), validated by `bun eval/runner/lanes.ts check`.
- `eval/data/`: committed corpora and answer labels. Many Markdown files here are test inputs, including deliberately flawed skills.
- `eval/reports/`: temporary run output, ignored by Git.
- `docs/benchmarks/`: published explanations and the measurements supporting them.
- `docs/receipts-manifest.json`: artifact paths, hashes and selected expected values checked by tests.
- `test/eval/`: the main suite run by `bun run test`, which also runs the unit tests colocated under `eval/`, the Python orchestrator tests and the validators.
- `node_modules/gbrain`: the installed dependency, or a linked checkout.

The LongMemEval embedding cache is local and uncommitted. Its default location is under `eval/reports/longmemeval/embed-cache/`. A fresh clone has no warm cache. Never describe repeated API work as free unless the particular runner caches it.

## Shape of a top-level document

README.md, the hub pages in `docs/` (index, settings, retrieval lessons, comparisons) and the guides in `eval/` (README, CONTRIBUTING, CREDITS) have two parts:

1. **Current state, on top.** A first-time reader, human or agent, learns what gbrain does at the commit `package.json` pins, in present tense. Only [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the pin's version and commit; every other page links there, so a re-pin changes one page. Give each number its gbrain commit. Replace a superseded claim instead of appending an "Update" or a dated amendment beside it.
2. **`## Changelog`, at the bottom.** Newest first, one `### YYYY-MM-DD: <what changed>` entry per change, linking the commit, saying what changed on that page (old value to new value) and why. History, superseded numbers and corrections to earlier wording live here, in dated reports and in CHANGELOG.md. A published number later found invalid or overstated is listed in [docs/corrections.md](docs/corrections.md), not in a current-state part.

README's current state has three parts, in this order: **what gbrain does** (capabilities in plain words), **current results** (one table, each number with its gbrain commit and report) and **how gbrain compares** with other systems, to the best we know. Put gbrain's best foot forward, exactly: lead with what it does well, keep each comparison on a matched metric, and list known limits after. Never add an "Update, <date>" block; fold a new result into the right table and record the change in the changelog.

When you change one of these documents, update the current state and add its changelog entry in the same commit.

## Shape of a benchmark report

Every report, finding file and investigation write-up opens with its takeaways. After them, use the structure that makes the result easiest to assess. The default is:

1. **Two or three takeaways, then the finding.** Open with 2 or 3 plain bullets, each in the form "We learned X. You should do X." What works comes first: where gbrain, gstack or our harness help, and why that matters to someone building agents. What didn't work comes second, stated plainly and never buried. When the main result is a null, lead with the useful lesson the data supports, with its number (for example "you don't need X; plain Opus already does Y"), and state the null right after it. Then give the tested configuration, the date and the main measurement, and say whether the result is one we recommend or an experiment that remains inconclusive. Our own mechanics (issue codes, ledger paths, gate details) go at the end of the report or in the pull request's closing Agent notes section.
2. **The concrete case.** Show the sort of question or input involved, explain what the system has to do, and define unfamiliar terms. Clearly label invented examples.
3. **The experiment and results.** Describe the corpus, comparison arms, metric and sample size. Include the head-to-head table, relevant breakdowns and the settings that changed behavior. Explain what each important number means.
4. **What to use and what to avoid.** Connect the evidence to a workload. Report losses, errors, tuning, weak controls and incomplete measurements beside the claims they qualify.
5. **Reproduce and inspect.** Give repository-root commands, dependency and dataset identities, required keys, output paths and observed run time. Link the raw results and any charts.

The takeaways change the order, not the evidence. The preregistered primary result is always one of the bullets, with its interval, and a secondary or exploratory result is labeled as such and shows its interval. A null is not proof that two setups are equal: unless a preregistered margin shows they are, call it no measurable difference at that sample size. No number is rounded in our favor, no caveat is dropped, and disclosures follow [docs/disclosures.md](docs/disclosures.md), both where the lines go (a finding file keeps them in its closing Disclosures section) and what a result favoring a disclosed company must also show.

Don't publish what a finding cost. Show a cost only where it is part of the lesson, such as cost per correct answer between two setups or a per-task price the design depends on. Program totals, budgets, caps and spend stay out of public docs (CHANGELOG.md included), commit messages and pull request bodies; they belong in the tracking issue and private notes. This covers what we write; raw receipts and ledger files keep the fields they recorded, as the evidence rules below require.

A report must make sense on its own. Introduce gbrain and any external benchmark briefly, with links to their primary sources. Explain each compared adapter in terms of what it does, the feature it exercises, and the practical reason to test it.

Use tables and charts when they improve understanding. Keep original charts with historical results. New charts must come from identified measurements; do not redraw an old chart to imply a new run.

## Evidence rules

- **Do not rewrite the experiment.** Preserve benchmark inputs, model-produced output, raw receipts, frozen prompt text, labels, dates and historical measurements. Rewrite the explanation around them.
- **Name the denominator.** Recall of all required sessions, recall of any required session, document recall, precision and answer accuracy answer different questions. Never combine them under one “accuracy” number.
- **Compare matching conditions.** Identify dataset revision, top-k, configuration, model, dimensions, version and any tuning. Different metrics or datasets may provide context but do not establish a ranking.
- **Separate control from capability.** Hash embeddings and scripted models can prove the harness works. Their scores cannot prove real search or model quality.
- **Treat errors explicitly.** Follow the runner's accounting rules. A missing key or a partial run is not a passing full benchmark. Never hide a failed adapter from the results.
- **Keep provenance.** Copy worthwhile receipts out of `eval/reports/` before a later run overwrites them. Include per-question results when available.
- **Keep large archives out of git.** A compressed receipt archive over 5 MiB, or a results change adding more than 25 MiB in all, goes to a GitHub Release with `bun eval/runner/receipt-artifacts.ts publish`, which pins its URL, sha256 and size in `docs/receipts-manifest.json` under `external_archives`; recounts read it through `fetchReceiptArchive`, which refuses mismatched bytes. CI's `added-files` job refuses a large added file unless `scripts/added-file-allowlist.json` lists its path and blob id with a reason. [docs/receipt-archives.md](docs/receipt-archives.md) has the steps. Never rewrite history to remove an archive already committed.
- **Disclose missing evidence.** A historical table without raw results stays historical. New measurements belong beside it, with their own date and code identity.
- **Protect private data.** Public examples use the fictional corpora or generic placeholders. Do not publish real personal notes, names or secrets.
- **A private experiment needs no preregistration, approval or registry entry.** Use the right model and settings, give every arm the same cases, grade blind, keep to its budget and make a few quick test calls first. It publishes no number.
- **A published number, or a test that decides what ships, is preregistered.** The registry entry carries the fields in [PREREGISTRATION-TEMPLATE.md](docs/benchmarks/PREREGISTRATION-TEMPLATE.md#registry-entry): what each outcome changes, the pilots, the judge check and the interim look. `bun eval/runner/prereg.ts` checks them in CI.
- **Use the shared helpers.** `eval/runner/stats/pass-k.ts` reports `pass^3` beside `pass@1` for suites with repeated trials, so a one-off pass doesn't read as a reliable one. `eval/runner/stats/bineval.ts` runs a pairwise judge in both orders on YES/NO questions, and counts a flip as `cant_tell`. `eval/lanes/registry.json` keeps saturated suites (95% or more, watched for regressions) apart from those with room to improve, and `eval/runner/slice-matrix.ts` breaks a result down by slice.

The artifact manifest checks selected hashes and values; it does not verify every sentence in the docs. Review prose claims and links separately.

## Running and publishing work

Start with the smallest check that can catch a broken setup. Read the runner's flags before starting a paid run; there is no universal smoke or cost-limit flag. `BRAINBENCH_N` controls only runners that read it, and the LLM semaphore is not a global spending cap.

Use the task's authorized budget and scope. Preserve failed and partial measurements. Do not regenerate benchmark corpora as part of a documentation change or to obtain a better score.

For a published number, write the question and the decision rule before the run, and report every arm, the unsuccessful
ones included. Save the raw output, resolved settings and code identities.

### Leave no copies behind

A run that needs its own checkout uses a reduced one, without the old results. It takes about 0.2 GB instead of more than 4 GB:

```sh
git clone --filter=blob:none --sparse https://github.com/garrytan/gbrain-evals <folder>
cd <folder>
git sparse-checkout set --no-cone '/*' '!/docs/benchmarks/*/' '*.md' '/docs/benchmarks/preregistrations.d/'
```

If a command needs an old result file, add its path with `git sparse-checkout add`.

When a run closes, keep one saved copy of each brain, with its checksums, and the answers, judgments and ledgers. Delete the working copies of the brains, and delete the checkout once its commits are on GitHub and it holds no files of its own.

The run's plan names who clears up and by which date.

### Test lanes and CI

CI is the one full test run. Run the tests your change touches, then push. A change we can undo needs passing tests and
CI only, with no review and no /ship receipt: write `NOT REVIEWED: can be undone` and how to undo it in the pull request.
Only a mistake that couldn't be undone still needs review first: lost data, a leaked secret or private detail, a wrong
published number or spending nobody planned.
When /ship does run, it takes CI's result for the exact tree instead of running the suite again (`.gstack/pregate.json`,
`scripts/ci-tested-tree.ts`). CI's `tested-tree` job fails when a test file registers no tests, so give each at least one.

CI clones without file contents (`filter: blob:none`) and checks out only the files its jobs read (`scripts/ci-sparse-checkout.ts`): everything outside `docs/benchmarks/`, the files directly in it, every Markdown file, the preregistration registry, every artifact the receipts manifest pins and the paths in `scripts/ci-sparse-paths.txt`. When a test starts reading another file under `docs/benchmarks/`, add that path to the list, or CI fails with a missing file.

CI splits the Bun suite into 24 shards by the per-file times in `test/timings.json` and runs them as six jobs of four concurrent `bun test --shard` processes (`scripts/test-shards.ts --job`), each job with a 15-minute limit. Bun shards whole files, so one slow file can't be split, and a file the timings don't list counts as a median file. When you add a test file that takes more than a minute, or a shard job nears 10 minutes, refresh the timings from a CI run's `tested-files-*` reports with `bun scripts/test-timings.ts` (its header has the commands).

/ship's reviewers leave out bulk records with no settings change when they sit in a `records/` folder at any depth
under a results folder: `review_exclude_paths` in `.gstack/ship-policy.json` matches `docs/benchmarks/*/**/records/**`.
Put a results pull request's per-question answers, judgments, rows and transcripts there and it needs no exclusion
pull request first. Keep receipts, run configs, lease files, the write-up and recount scripts outside `records/`, so
they stay in review; gstack also keeps code, config-named files such as `manifest.json` and any file a program names by
its full path in review wherever they sit. Data elsewhere, such as a new dataset under `eval/data/`, still needs its
own pattern, landed before the pull request that adds it, because /ship reads the policy from the base branch.
`records/` is public and skips review, so it holds only synthetic or public data: never a real person's private
details and never content from a private brain. A results folder dated 2026-11-30 or later keeps its `.ndjson` and
`.jsonl` files (compressed or not) under `records/`; `test/eval/results-records-placement.test.ts` fails one that sits
anywhere else.

A check should stop a change only for harm that can't be undone: lost data, a leaked secret or private detail, unplanned
spending, a wrong published number, missing evidence, or code that doesn't work. A check that only warns is listed in
[docs/warn-only-checks.json](docs/warn-only-checks.json), which says what it finds, why it warns, what still blocks and
how to switch it back. The checks read that file, so the entry is both the record and the switch. It holds wording and
layout, and lists that only describe something. A list that decides what runs still blocks when an entry is missing.
Tests check wording through [test/support/wording.ts](test/support/wording.ts), and check spending, private names and
evidence with `expect()`, so those still fail.

A new check may block only when a comment beside it names the permanent harm it prevents. Otherwise it warns, with an
entry in that file. Tests of what the code does, type checks and builds always block. Existing required checks stay as
they are. A check on security, data or permissions keeps blocking until someone has read it in full. Fix titles, wording
and formatting once, before the pull request opens; after that they don't hold it.

A serious review finding stays open in the pull request, and its author can't delete, leave out or downgrade it. It
closes on a test that failed with the bug and passes with the fix at the exact commit, on a run that shows it doesn't
happen, or when Garry Tan accepts the risk in his own words. A reviewer confirms a fix only when no test can, in a
review that is already running.

### Versions and the changelog

A pull request never edits `VERSION`, the `version` in `package.json` or a released section of CHANGELOG.md. It adds its changelog entry as `changelog.d/<branch-slug>.md`: the entry text only, with no `## [x]` heading, opened with `bump: minor` or `bump: major` front matter only when the change warrants more than a patch. [changelog.d/README.md](changelog.d/README.md) has the format, and /ship writes the file in its changelog step. Write a fragment's links from the repository root, as in CHANGELOG.md, because the release copies its text into CHANGELOG.md unchanged and `scripts/check-links.py` checks fragment links from the root. `.gstack/ship-policy.json` sets `merge: direct`, `changelog_fragments`, `bump: patch` and `land.merged_checks`.

Each pull request merges at its own green head. A GitHub ruleset on main requires one check, CI's `merge-gate` job, which
fails unless every job it waits on succeeded. The branch doesn't have to be up to date with main. Merge the exact commit
CI passed (`gh pr merge --match-head-commit <sha>`). A results pull request whose counted runs ran from commits on its own
branch merges as a merge commit, so those commits stay in main's history.

Releases are batched: cut one when `changelog.d` on main holds three or more fragments, or once a fragment has waited a
day. `git fetch origin main && bun scripts/release-due.ts` prints whether one is due. A release pull request needs no
/ship receipt.

1. **Stamp and push the release branch.** From a checkout of this repository, preview with `gstack-release-stamp open --base main --dry-run`, which pushes nothing, then run it with `gh` switched off, so it stops after the push:

   ```sh
   nogh=$(mktemp -d) && printf '#!/bin/sh\necho "gh is switched off" >&2\nexit 1\n' > "$nogh/gh" && chmod +x "$nogh/gh"
   PATH="$nogh:$PATH" gstack-release-stamp open --base main
   ```

   It stamps origin/main in a throwaway worktree (the next patch version in `VERSION` and `package.json`, and every fragment folded into one CHANGELOG.md section with the files deleted), pushes that commit to `release/<version>` and prints `PUSHED: release/<version> <sha>`. It then stops with `RELEASE_STAMP_INVALID` and "`release/<version>` is pushed, so open its PR by hand". That stop is expected, because the tool opens its pull request with `gh pr create` and has no option to skip that step. When changelog.d on main holds no fragment, the preview and the run stop with `RELEASE_STAMP_EMPTY` instead, because there is nothing to release.
2. **Open the pull request without `gh`.** Use your platform's pull-request tool; on Capy that is `tools.pr.create` with `head: "release/<version>"`, the title `Release v<version>` and a body with one plain line per change, with its pull request, taken from the folded CHANGELOG.md section. Never edit the release branch.
3. **Report it ready.** When every required check is green at `<sha>` and the pull request's head is still `<sha>`, report it ready to merge with `<sha>` as the pin.
4. **Merge.** The maintainer merges it with `gstack-ship-queue land --pr <n> --pin <sha>`. If another pull request landed after the stamp, land refuses with `RELEASE_STAMP_INVALID`; run step 1 again, which replaces the branch and updates the same pull request, and report the new sha.

### Choose the gbrain build

Every new run, development or counted, measures gbrain's newest release at the moment it starts (Garry, 2026-11-16:
"We don't care about old Gbrain builds. We care about newest always!"). The newest release is the highest version tag
merged into gbrain's master (`git ls-remote --tags https://github.com/garrytan/gbrain.git` lists the tags). It is not
the weekly `stable` tag, the `latest-stable` alias or this repository's `package.json` pin when that lags.

- **Move the pin to it.** `bun eval/runner/gbrain-pin.ts bump` moves `gbrain` in `package.json` and `bun.lock` to the
  newest release, rewrites the pin line of [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin), the one
  page that names the pin, with a changelog entry there, writes a `changelog.d` fragment, and prints the commit range
  and gbrain's changelog in between; it exits 2 when that release is already pinned. Read the printed changelog for
  changes that break the harness, and describe a new capability on that page by hand when it matters. Results
  measured at older commits keep naming their commit, and a re-pin changes no published number.
- **A preregistration names "newest release at launch".** If a newer release lands before the experiment's first
  counted gbrain run, re-pin in a dated amendment committed before that run.
- **The build freezes once counted gbrain runs start,** so the experiment's numbers stay tied to one commit, which
  the results record. A results branch keeps that pin when it merges main: resolve `package.json` and `bun.lock` to
  it until its counted runs finish, then take main's pin at the last main merge, so main never moves back.
- **Run an older build only when the question is about that build,** such as a regression bisect or a
  stable-versus-master check, and say so. The nightly check keeps `stable` only as master's regression reference.
  `gbrain-cues` and `gbrain-reader` are frozen pins of the experiments that name them
  ([eval/runner/pins.ts](eval/runner/pins.ts)); new work uses `gbrain`.

### Choose models

Every new run uses the newest frontier models in every role, always (Garry, 2026-12-23): agents, readers and optimizers
under test, judges, labellers and panel seats. [frontier-models.json](eval/runner/frontier-models.json) names the newest
model of each family and every live default reads it, so moving to a new model is one edit there, plus its price in
`eval/runner/budget-ledger.ts`. A new judge or reader starts a new series: never put its numbers in one table or trend
with the old one's.

- **Test the newest Claude Opus, Gemini Neon and GPT Astra equally,** today `claude-opus-5-6`, `gemini-4-neon` and
  `gpt-6.3-astra`: a new run that compares models gives each the same questions and the same repeats. `particle-1` stays
  as the low-cost model. If a run has to shrink, every model gets fewer questions; no model is dropped or gets fewer
  than the others. The first table shows all of them with cost per correct answer.
- **Judge with the newest model of another family:** `gpt-6.3-astra` judges the others, and `claude-opus-5-6` judges
  Astra's answers. This covers benchmarks with an official judge too. No model judges its own family, `particle-1`
  never judges a counted cell, and a blind panel leaves out the judge's family and keeps Google voters off
  `gemini-4-neon`.
- **These keep another model:** a finished or running study and its published rows, gbrain's own default and a compared
  system's own default (tested as shipped), a pinned outside harness, and a cheaper model that is what the eval
  measures. `DEFAULT_MODEL_EXCEPTIONS` in `eval/runner/model-defaults.ts` lists them with reasons; a default missing
  from it that falls behind the list warns.
- **Never in a new run:** `gpt-4o`, `gpt-4o-mini` and `gpt-5.4-mini`, whose calls are refused, and `gpt-6.2-sol`. Fable
  runs only in small smoke tests. Sonnet and Haiku are under test only when the run asks about that tier.
- **List every model with its role** in the registry entry's `models`
  ([shape](docs/benchmarks/PREREGISTRATION-TEMPLATE.md#registry-entry)); a compared system's own default has role
  `system-internal`.
- **Calling them.** `particle:particle-1` uses `https://api.particle.ai/v1` with `PARTICLE_API_KEY`, Chat Completions
  only; send `reasoning_effort` (`high` in counted cells) and an output limit with room for reasoning.
  `gemini:gemini-4-neon` uses Google's OpenAI-compatible endpoint with `GEMINI_API_KEY`, `high` effort and at least
  32,768 output tokens. A runner with no route for one of these four models lists it under `models_not_run` with the
  reason.
- **Read a ceiling as a ceiling.** A model at 100% on every arm can't show a difference; it is neither a win nor a tie.

To add a category, follow the "Add a category" checklist in [eval/CONTRIBUTING.md](eval/CONTRIBUTING.md): registry row and preregistered promotion rules first, the shared hermetic environment, the paid-arm guard, the scorer mutation kit and the bug ledger.

Follow the current task's branch and review instructions. This guide does not authorize pushing, merging or publishing.

## Match a change to a useful test

| Change | Relevant experiment |
|---|---|
| Source ranking or bulk chat dominating notes | Cat13b source swamp |
| Retrieval, expansion, reranking or answer generation over conversations | LongMemEval |
| Conceptual search and paraphrases | Cat13 |
| Relationship ranking | Relational queries and graph-specific controls |
| Source separation | Source-isolation and multi-source tests |
| Transcript ingestion, fact extraction or synthesis | Cat35 |
| Automatic memory injection and continuity | Cat34 |
| A shipped skill (`query`, `briefing`, `fact-check`) or SkillOpt itself | None measures the effect: the SkillOpt optimizer benchmark is retired because frontier models saturate its task sets ([finding](docs/benchmarks/2026-11-03-skillopt-retired.md)), and Cats 30 to 33 are deprecated, because gbrain's iterative loop is to be removed on or after 2026-12-03. `bun eval/runner/n15-skillopt-method.ts` keyless still checks the frozen task sets |

A feature change should have evidence on the behavior it changes. A benchmark that stays flat can still provide a useful regression check. For changes outside the current task, record follow-up work rather than silently expanding scope.

## Comparisons and historical documents

Maintain the dated source list in [comparison-systems.md](docs/comparison-systems.md). Prefer published artifacts and primary sources. State when we recomputed another system's score rather than quoting its authors.

When a claim changes, keep the old result identifiable and explain the new evidence. Keep changelog dates, attribution, audit identifiers and unfinished work intact while making their descriptions easier to read.

## Changelog

### 2026-12-23: Opus, Gemini Neon and Astra are tested equally

"Choose models" adds GPT Astra to the models a new comparison tests, with the same questions and repeats as Opus and
Gemini Neon, and says how a smaller run is cut (Garry Tan, 2026-12-23). Opus judges Astra's answers. Before, Astra only
judged. Finished and running studies and the nightly check are unchanged.

### 2026-12-23: Runs clear up after themselves

New section "Leave no copies behind": runs use a reduced checkout, keep one saved copy of each brain, and name who
clears up and by when. Finished runs had left dozens of full checkouts and up to five copies of the same brain.

### 2026-12-23: Judges that gbrain calls use the newest models too

"Choose models" no longer excuses the judges gbrain itself calls: gbrain v0.60.883.0, now pinned, works with Opus 5.6
and Sonnet 5.6 in every call. Cats 30 to 33 moved with it.

### 2026-12-23: Shorter rules for private experiments, reviews and merging

A private experiment, quick or long, needs no preregistration, approval or registry entry, so the separate quick-look
rule is gone. A change we can undo needs tests and CI only. The /ship lane, carry and land walkthroughs, the six-step
report list and the changelog entries before this date are deleted. Rules for published numbers, budgets, keys and
serious review findings are unchanged.

### 2026-12-23: Every new run uses the newest models in every role

"Choose models" is rewritten around one list, `eval/runner/frontier-models.json`, after Garry Tan's direction of
2026-12-23. Judges move too: a benchmark's official judge no longer stays in a new run, Cat 40 Hard's `gpt-6.1-sol`
included. gpt-4o is refused with no exception. The
eval-loop bullet under "Evidence rules" now says first that it covers published numbers and tests that decide what
ships, and what a private experiment keeps instead.

Earlier entries are in git history.
