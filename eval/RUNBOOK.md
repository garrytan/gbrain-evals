# Running the benchmarks without surprises

Use this guide when setting up a run or investigating a failure. For choosing a benchmark, start with [eval/README.md](README.md). Run the commands below from the repository root.

## Install the code being tested

```sh
bun install --frozen-lockfile
ls -ld node_modules/gbrain
```

The dependency is pinned to a GitHub commit in `package.json`. A symlink means a local checkout is linked instead. Record the actual loaded revision before comparing results.

If a `gbrain/*` import fails, check the installation and whether a stale local link points to an incompatible checkout. Use `bun link gbrain` only after registering the intended checkout with `bun link` in that checkout.

If PGLite reports a missing `pglite.wasm`, check that `@electric-sql/pglite` is installed and that no stale local link points at an old gbrain checkout. gbrain's embedded-asset resolver finds the hoisted PGLite copy at the current pins, so v0.10.1 removed the old postinstall link script. A quick check is `bun -e "await import('gbrain/pglite-engine')"`.

## Know which APIs the command calls

| Work | Keys or services |
|---|---|
| Query validation, receipt checks, keyword baseline, graph-template retrieval, type accuracy | No model API required |
| Vector and hybrid retrieval in the multi-adapter runner | `OPENAI_API_KEY` |
| LongMemEval retrieval | Key for the selected embedder; `ANTHROPIC_API_KEY` for generative expansion; `VOYAGE_API_KEY` for Voyage reranking |
| Cat14 calibration and Cat15 claim extraction | `ANTHROPIC_API_KEY`; their embedding setup is handled by the runner |
| Cat30–33 SkillOpt (deprecated: deleted once gbrain's removal of its iterative SkillOpt loop, due on or after 2026-12-03, reaches the pin) | `ANTHROPIC_API_KEY`; `OPENAI_API_KEY` for the default judge (`gpt-6.1-sol`), which makes LLM judge calls only in Cat32 |
| Cat34 memory conformance | No model API; the subprocess removes provider keys |
| Cat35 transcript distillation | `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` |
| Regenerating model-written corpora | Usually `ANTHROPIC_API_KEY`; read the particular generator first |

Set keys in your environment using your normal secret-management method. Do not put real keys in commands saved to reports.

A skipped adapter or incomplete receipt is not a measured pass. Some runners accept `--allow-skip` to acknowledge missing prerequisites, but the skip remains part of the result.

## Authorize spending with the budget ledger

LongMemEval, Cat13 and Cat35 refuse to make provider requests until you pass `--budget-usd <dollars>` (or set `BRAINBENCH_BUDGET_USD`). Each run prints its cost estimate first and refuses when the estimate is above the budget. A live Cat14 or Cat29 run needs `--budget-usd <dollars>` or `--budget-run-id <id>` naming an open ledger run, and a live Cat15 or Cat25 run needs `--paid --budget-run-id <id>`. When `all.ts` dispatches them, it passes its own budget run and ledger.

Every request to a paid provider host is reserved in a ledger before it is sent, including SDK retries and the requests gbrain makes internally during extraction and synthesis. After the response, the reservation is reconciled to the provider-reported usage. A request whose usage cannot be read is charged at its full reservation. A reservation that would take the run past `--budget-usd`, or all runs together past the program cap, is refused and the request is never sent.

- The ledger is a SQLite file at `.budget/ledger.sqlite` (gitignored). Use another with `--budget-ledger <path>` or `BRAINBENCH_BUDGET_LEDGER`; create it first with `bun eval/runner/budget-ledger.ts init --budget-ledger <path> --program-cap-usd <dollars>`. A path ending in `.json` means its `.sqlite` sibling, and an old `ledger.json` migrates on first use.
- The program cap is recorded in the ledger ($500 unless `init` set another). Runners use the recorded cap; an explicit `--program-cap-usd` or `BRAINBENCH_PROGRAM_CAP_USD` that disagrees is refused. Change it with `set-cap`, only with the user's approval.
- Reservations left open by a crash stay counted against both caps.
- `bun eval/runner/budget-ledger.ts status` prints committed spend, open reservations and what is left of the cap; `verify` checks the file.

The full guide, including migration, recovery and the event-loop lag recorded in every receipt, is [docs/budget-ledger.md](../docs/budget-ledger.md).

The receipt's `cost` and `delivered_tokens` fields come from this ledger.

## Raise a running Q1 lease

`eval/runner/q1/raise-lease.ts` raises a running lease of a Q1 campaign on both ledgers: the lease's reservation in the campaign ledger, then the VM lease ledger over `ubi-runner ssh`. The file lives outside the campaign's hashed tree. Run it from the checkout of the freeze the campaign runs, with that freeze's state directory. A state directory of another campaign, or of another freeze of the same campaign, is refused.

```sh
bun eval/runner/q1/raise-lease.ts raise --campaign <manifest.json> --state <dir> --lease <id> --usd <new lease> --reason "<who approved it and why>" [--dry-run]
bun eval/runner/q1/raise-lease.ts show --campaign <manifest.json> --state <dir> --lease <id>
```

- **One raise at a time per freeze.** A raise holds `<state>/raise.lock`, in the freeze's state directory, from reading the lease's amount until its record is written. The lock records the holder's pid, host, start time and arguments. Any other raise, dry run included, is refused at once while the lock is held and never waits. A raise whose record cannot be written keeps the lock.
- **A stale lock.** Nothing breaks a lock automatically. After a crash, a lost session or a record that could not be written, the lock refuses every raise until the person running the campaign clears it. They first run `show` for the holder's lease (the lock file names it) and compare its `lease_usd` with the VM's `budget_usd`. If the VM holds more, the raise reached the VM without a record: they append a record for that lease to `<state>/raises.ndjson` with `from_usd` set to `lease_usd`, `to_usd` set to the VM's amount, `vm_ledger` and `vm_cap_usd` from `show`, and a `reason` naming the reconciliation. If the VM does not hold the raise, or `show` reads no VM because the lease has closed, they compare the host ledger with the lease, because a crash after the host reservation and before the VM step leaves the host holding a raise that `raises.ndjson` never records. The refusal that names the lock prints what it read: the lease's ledger entry, what the host ledger reserves for it and whether it is settled, and the lease's launch amount plus its recorded raises (each rounded to the cent, a confirming copy counted once), with the difference. Any raise of the campaign, `--dry-run` included, prints that refusal again while the lock is held and changes nothing; `show` prints the lease's `usd`, `entry_id`, status and recorded raises, and `bun eval/runner/budget-ledger.ts status --budget-ledger <ledger> --budget-run-id <run_id>`, run from the checkout's root with the `ledger` and `run_id` in `<state>/campaign.json`, prints the campaign run's totals. If the host holds more or less than the lease and its recorded raises, or the refusal could not read them, they stop there: they edit neither the ledger nor `raises.ndjson`, leave the lock held, and bring those amounts to the campaign owner (GBEV-3 for BG1). Until the owner resolves it, a BG1 campaign refuses every reserve, launch, resume and payload once that lease has closed. Otherwise they change nothing. Then they run:

  ```sh
  bun eval/runner/q1/raise-lease.ts clear-stale-lock --campaign <manifest.json> --state <dir> --confirm <campaign id>
  ```

  It refuses while the holder's pid is still running on this host, and only clears with the campaign id typed out.
- **A refused VM step.** When the VM lease ledger refuses the raise, or the VM step fails before its COMMIT, the host reservation is given back. If giving it back fails too, the error names both failures and the amount the host still holds. Don't give it back by hand: `show` prints the lease's launch amount and recorded raises, and `bun eval/runner/budget-ledger.ts status` the campaign run's totals, as in "A stale lock". Stop there, change neither the ledger nor `raises.ndjson`, and bring the error and those amounts to the campaign owner (GBEV-3 for BG1).
- **An unknown raise.** A VM step that ends without a result (a timeout, an ssh error, output that does not read back) keeps the host reservation and appends the raise to `<state>/raises.ndjson` with `vm_result: "unknown"`, so the campaign and its block cap count the raised amount. Reconcile it only in the safe direction. While the lease runs, read the VM ledger's `budget_usd` with `show`. Only when the VM holds the raised amount, append a confirming copy of the unknown record to `raises.ndjson` with no `vm_result`, `vm_ledger` and `vm_cap_usd` from `show`, and a `reason` naming the reconciliation. When the VM holds the old amount, change nothing: the unknown record stands until the lease settles, so the campaign, its block cap and the host reservation all count the raised amount, and a further raise of that lease is refused because the VM does not hold it.

## Start with a narrow run

```sh
bun run eval:query:validate
bun eval/runner/validate-data.ts --quiet
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --adapter grep-only --queries relational
```

For the full four-adapter relational comparison:

```sh
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --queries relational
```

`BRAINBENCH_N` changes the number of runs in this scorer; its default is 5. It is not a universal repeat count for every category. The vector and hybrid adapters build fresh state per run, so repeated runs can repeat embedding work.

`bun run eval:brainbench` launches many different categories. The default is two subprocess slots. `BRAINBENCH_LLM_CONCURRENCY` limits participating judge calls within a process; it is not a global provider-call or spending limit. Read category-specific budgets before launching the sweep.

## Search returns no useful results

For a hybrid adapter, verify that ingestion created chunks and embeddings. Calling `engine.putPage` alone does not populate everything `hybridSearch` needs; the comparison adapter uses `importFromContent`.

For a graph comparison, inspect whether the question family is supported. The multi-adapter graph baseline recognizes specific relational templates. It does not provide a general natural-language graph parser.

For a configuration experiment, inspect the resolved settings and observed behavior in the receipt. A value echoed into configuration does not prove an unknown key affected search. Cat13's reranker and keyword-confidence checks add explicit observations for those features.

Keep a low score separate from a harness failure. A valid run in which gbrain misses the answer is useful evidence; a run whose adapter never initialized is not a clean comparison.

## LongMemEval takes longer or costs more than expected

The full dataset and embedding cache do not ship with the repository. Download the revision named in the report, and pass its path explicitly.

```sh
bun eval/runner/longmemeval.ts \
  --path ~/datasets/longmemeval/longmemeval_s.json \
  --top-k 5 --stratify 2 --adapters hybrid \
  --embedding-model openai:text-embedding-3-large --embedding-dims 1536
```

The small stratified sample checks setup; it is not the published full score. The runner's default top-k is 8, so five-result comparisons must specify 5.

The default cache directory is `eval/reports/longmemeval/embed-cache/`. Reuse only a cache for the matching model and dimensions. Warm embeddings remove repeated embedding charges, not expansion, reranking or answer-generation charges. Historical cold embedding cost was about $2; measure the present run instead of treating that as a cap.

Use the runner's `--ndjson` option for resumable per-question output. Preserve that stream as well as the aggregate if the result will be published. [Cache details](data/longmemeval/embed-cache/README.md).

## Cat35 refuses its cost preflight

The default `CAT35_HARD_STOP_USD` is $40. Since 2026-11-01 the defaults are Opus 5.5 distilling and a `gpt-6.1-sol` judge: the two-transcript smoke projects $3.24 and a full run $53.40, so a full run refuses unless you raise the cap explicitly (`CAT35_FULL=1 CAT35_HARD_STOP_USD=60 ... --budget-usd 60`). Neither projection has been measured yet. The historical full run on Sonnet 4.6 projected $45 and required an explicitly chosen $50 cap, despite measuring about $6.20 in judge and fact-extraction costs.

This preflight is deliberately conservative. More importantly, the measured receipt excludes dream-subagent spend because the underlying phase API does not expose it. A receipt total is therefore not a complete invoice.

The default Cat35 command runs two transcripts as a paid setup check. `CAT35_FULL=1` selects the full corpus. Match the task's authorized budget before increasing a cap.

## Cat 40 Hard stops with exit code 3

Cat 40 Hard runs exit 3 with a stable code (for example `HARD_JUDGE_REQUIRED` or `HARD_BUDGET_SHORT`) and print what failed, the fix and any decision Garry must make. Every code, every paid step's command, output path, projection and wall clock are in the [Cat 40 Hard runbook](../docs/benchmarks/cat40-hard/RUNBOOK.md). Hard commands always pass `--judge gpt-6.1-sol`; v1 Cat 40 commands without it are refused on a Hard world. `scripts/cat40-hard.sh hello` checks a setup at $0.

## Query validation fails

**A temporal question needs a date.** Set `as_of_date` to `"corpus-end"`, `"per-source"`, or a specific ISO date. If the question is not temporal, clarify its wording. The trigger rules live in `eval/runner/queries/validator.ts`.

**A slug has the wrong shape.** Use a lowercase `directory/page-name` identifier. Then verify that it names an actual page; syntax validation alone cannot establish that.

**An ID is repeated.** Give each question a unique ID. Built-in fuzzy questions use `q5-`, and externally authored placeholders use `q55-`. The scaffolder generates a `q-` identifier.

**An answer-only or abstention item is absent from the retrieval score.** The multi-adapter scorer excludes questions without document relevance labels and records those exclusions. They need a different scoring task.

## Tests hang or fail

```sh
bun run test
bun test test/eval/query-cli.test.ts test/eval/receipts-manifest.test.ts
```

The first command runs the repository suite: the Bun tests under `test/eval/` and `eval/` as four concurrent `bun test --shard` processes (`TEST_SHARDS` changes the count), the Python orchestrator tests and the validators. `bun run test:serial` runs the Bun tests in one process, which is slower but easier to debug. In-memory test brains load a pre-migrated PGLite snapshot per embedding shape from `node_modules/.cache/gbrain-evals/pglite/`; set `GBRAIN_EVALS_PGLITE_SNAPSHOT=0` to replay migrations cold. The second command isolates inexpensive checks. Other useful focused tests include:

```sh
bun test eval/runner/queries/validator.test.ts
bun test eval/runner/adapters/grep-only.test.ts
bun test eval/runner/adapters/vector.test.ts
bun test eval/generators/world-html.test.ts
```

Since v0.10.1, `bun run test` and CI include these colocated tests.

At gbrain v0.46.3, PGLite teardown could freeze Bun's test runner in a synchronous WASM loop. That particular problem stopped reproducing at the v0.47.8.0 pin. If it recurs, use an external process timeout to isolate it; a frozen runtime may not service Bun's own timeout.

## Browse the fictional world

```sh
bun run eval:world:render
```

Open the generated `eval/data/world-v1/world.html` in a browser. `eval:world:view` also tries to open it automatically using the platform's desktop command. A cloud machine may have no desktop to open.

If the rendered page is stale, run the renderer again. Unexpected unescaped HTML should be reported with the fictional entity slug and the input that produced it.

## Preserve the experiment

The committed corpora are the shared test inputs. Model-backed regeneration changes their bytes and can change the answers. Do not delete or overwrite `world-v1/` merely to troubleshoot a runner.

For an intentional dataset revision, choose a new corpus version, update the generator/output location and labels together, and validate the new data. A seeded generator can choose the same cases while a model still writes different prose.

Save a worthwhile run under a dated path in `docs/benchmarks/`, including its raw results, settings and code identities. Default files under `eval/reports/` may be overwritten by the next run. The [artifact manifest](../docs/receipts-manifest.json) and its tests check selected saved results; they do not validate every documentation claim.

## Finished results are queued for feature finding

Feature finding is meant to turn failures in finished evals into product findings. It is not in regular use: one nightly has queued a result by itself, but nothing has been turned into a finding automatically. Do not schedule `nightly-reconcile` or `weekly-synthesis` yet, and read their output as unreviewed.

When a runner saves a receipt, a nightly `night.json` or a weekly `settled.json`, a hook adds one line to `eval/reports/.feature-finding/pending-queue.jsonl`. The line holds the result's path, checkout, run identity, hashes and time, never its contents. The hook runs after the result is saved, changes no receipt, verdict, score or exit code, and skips the entry instead of waiting when another process holds the queue or the queue path is a link, pipe or directory. Without a queue folder of its own, it ignores receipts saved outside `eval/reports/` and `docs/benchmarks/`.

| Setting | Effect |
|---|---|
| `EVAL_FEATURE_FINDING_DISABLED=1` | Turns the hook off, and `analyze`, `nightly-reconcile` and `weekly-synthesis` too: each prints `switched_off`, reads no results, writes nothing, leaves the queue as it is and exits 0. Tests set it |
| `EVAL_FEATURE_FINDING_QUEUE_DIR=<dir>` | Moves the queue. `nightly-reconcile` reads the same setting |

Run the commands by hand from the repository root:

```sh
bun eval/runner/feature-finding/cli.ts inventory
bun eval/runner/feature-finding/cli.ts analyze --study <receipt or study folder>
bun eval/runner/feature-finding/cli.ts nightly-reconcile
bun eval/runner/feature-finding/cli.ts weekly-synthesis
```

`inventory` prints the committed studies. `analyze` reads one result. `nightly-reconcile` reads the queue and every result under `eval/reports/`, then removes the entries it handled. `weekly-synthesis` prints findings that more than one eval suite supports. None of the four edits a result.

### What reconcile records

- **Clean** needs proof: the result says it passed, lists no errors or findings of its own, has all its rows, and every row says it passed. When it compares gbrain with other systems, only gbrain's rows have to pass. A night's rows must come from the same night, build and suite version, and a row that doesn't name the suite version its night ran isn't proof. A receipt's own counts must agree with its different rows, so a row listed twice counts once, and a receipt without rows or without both counts isn't clean. Neither is a night that lists no suites or whose rows don't fit its item counts, or a week with a harness failure. Anything else without a finding is recorded as unknown, and `why` in the output says what was missing or which counts disagree.
- **New or old:** `newly_reconciled_by_age` counts and lists the newly reconciled results as `new`, `old` or `age_unknown`. New means that the run's `finished_at` is within the last 7 days and that no earlier `nightly-reconcile` or `analyze` with the same state file used the result, so it is new once. The build and the time reconcile first saw it play no part. Age unknown means no finishing time, one without a time zone, or one still to come. A week's `settled.json` records no finishing time, so its age is unknown.
- **A rewritten result** is reported once as a conflict. Reconcile analyzes a queued result only from a file with exactly the bytes that were queued, so it also finds one that moved within the folder it reads. A result that names its own run keeps that name whatever its queue entry says.
- **A missing result** stays queued and fails the run until its entry expires after 7 days, then is recorded as a gap. So is an attempt first found after a later attempt of the same run was recorded. An older version of the same result, copied without the newer one, is analyzed on its own and doesn't replace it.
- **What it could not read** is listed under `not_scanned`: links, also to a file in the repository, hidden folders, unfinished nights, nights run with `--fake`, unreadable folders and study folders that need `analyze`.
- **Who may read a finding** comes from the result's `audience_scopes`. Without one, findings go to `eval-maintainers` only. Findings from a published benchmark also go to `gbrain-evals-leads`: its files must be in `docs/benchmarks/`, all committed as they are on disk, with no redacted public copy beside the receipt. An audience it doesn't know gets nothing, and neither does an unqueued result from any other folder. When several files describe one result, the strictest label among them counts, whichever file or folder you name: a receipt and its public copy, or a study's report, stage 0a outcomes and receipts in one folder. A label beside it that is unknown or can't be read means nobody. A folder with both copies is read from the raw receipt. Whether a result is published is asked again on every run. Before anything is delivered or printed, every finding on file, also one from another suite, is narrowed to who may read its source now. If the source can't be read, was changed in any way or lies outside the repository, only `eval-maintainers` can keep it, and a label found on it still narrows further. A label on a file at the same relative path in another folder counts only when one of the two results doesn't name its own run, because it may then be a changed copy. A delivery that waited is sent only while its finding still stands. `analyze` runs as a maintainer, so it doesn't print a result maintainers may not read, and neither command quotes one in its reasons or errors.
- **Anything that isn't ours stops the run.** If the queue holds an entry for another scope or suite, a damaged or incomplete line or an invalid entry, or the state holds a result of another scope, `nightly-reconcile` and `analyze` stop. They read no result, deliver nothing, change nothing and exit 1. A changed, moved or copied result can't show whose it is, so going on could take someone else's. `nightly-reconcile` prints `stopped` and lists each file to look at with the reason: `corrupt_queue_entry`, `queued_for_another_scope`, `queued_for_another_suite`, `invalid_queue_entry` or `handled_for_another_scope`. `analyze` only says `held_by_another_scope_or_suite`. Evals keep queueing their results meanwhile, and the next run after the line is gone handles them. Both commands also look in the checkout's own state file and queue, so a trial with `--state-file` can't hide anything. There is no `--scope`: no command works for another scope.
- **A finding that another suite contributed** to this scope doesn't stop the run. While one is on file, a result is used only when a queue entry or an earlier run gives exactly that result to us. `analyze` refuses every other result, and reconcile counts them under `may_belong_to_others` and doesn't name them, not even under `not_scanned`.
- **A cause nobody measured** is worded as a guess.

### State files, trials and copied queues

An option can be written as `--name value` or `--name=value`. One the command doesn't know, one given twice or one without its value stops the command with exit 1 before it reads or writes anything.

`analyze` and `nightly-reconcile` save their state in `eval/reports/.feature-finding/state.json`. A second run that starts while one is still going waits up to 5 seconds, then gives up with `state_lock_timeout` and changes nothing, however long the first one takes. A killed run frees the lock at once.

For a trial, pass `--state-file <file>.json` in a folder of its own: `nightly-reconcile` then reads a queue in that folder and leaves the hook's queue alone, unless you also pass `--queue-file`. A state file must end in `.json`, and a queue file is always named `pending-queue.jsonl`.

Reconcile leaves entries from another checkout or machine queued and lists them as `skipped:queued_by_another_checkout`. The same happens to your own entries after you move or rename the checkout. `--take-over-queue` handles them too, for results in the folder it reads: add `--reports-dir docs/benchmarks` for published ones. Until an entry is handled, the result file it belongs to is reported as `skipped:waiting_for_its_queue_entry` and not analyzed. To read a night copied from its machine, work on a copy of its queue file, because reconcile removes the lines it handles:

```sh
bun eval/runner/feature-finding/cli.ts nightly-reconcile --take-over-queue \
  --reports-dir <folder holding night.json> --queue-file <copy>/pending-queue.jsonl --state-file <copy>/state.json
```

If a process dies while writing to the queue, it leaves a damaged line, and both commands stop until a person has looked at it, as described above. The other entries stay whole, and nothing is lost. Find out whose result the line was about. If it was ours, delete the line: reconcile finds the result again if it is under the folder it reads. If it wasn't, tell its owner before you delete it. Lines that earlier versions moved to `damaged-queue.jsonl` beside the queue stop the commands too.

## Sealed confirmation set

The [sealed confirmation set](../docs/benchmarks/2026-09-29-sealed-confirmation-protocol.md) is private. `bun eval/runner/sealed-confirmation.ts validate|run|answer` never read labels; `score` and `solvability` take the private labels path, refuse a file that does not match the commitment in `eval/data/sealed-confirmation-v1/manifest.json`, and append to the access log first. Do not run it for development: every run is a release decision and needs a committed preregistration. The unit tests use a small fixture built in code. The [v2 set](../docs/benchmarks/2026-10-01-sealed-confirmation-v2-protocol.md) uses the same runner with `--manifest eval/data/sealed-confirmation-v2/manifest.json`.

## Cat36 situation-aware recall and the all-category release gate

Cat36 asks whether generated situation cues help retrieve original evidence for indirect questions. The [2026-09-23 protocol](../docs/benchmarks/2026-09-23-situation-recall-protocol.md) defines the experiment, profiles, budgets, source-only construction boundary, and exact reproduction commands. It is not a published capability result. The declared candidate is `939232f1746381b4e932d620d6c709e29198f14c` (v0.55.0.0, installed as the `gbrain-cues` package alias since 2026-09-29), integrating upstream `31f257a0a7b218b40e03d302bc6913c99f26f0ec` (v0.54.1.1). The previous 470 and f324 candidates and registered 604 baseline keep their own identities and receipts. Publishable comparisons still require independent corpus relevance review, credentials, external budget enforcement, and complete live comparisons.

Start keyless:

```sh
bun run eval:cat36:smoke
bun run eval:cat36
bun eval/runner/situation-recall-regression.ts inventory
```

The first command scores one development family's four probes; the second scores all 160 development probes. Both explicitly run offline keyword plumbing, with no live generation or embedding calls, and write nonpublishable receipts. The source corpus is still constructed in smoke mode. CI bounds the smoke subprocess to 180 seconds. The inventory command does not run benchmarks; exit 2 lists unresolved required prerequisites rather than a pass.

Cat36's default output is a new `eval/reports/cat36-associative-retrieval/<timestamp>-<pid>/` directory with `build.json`, `probes.ndjson`, and `receipt.json`. Choose another new directory with `--output`. Keep the build and per-probe evidence beside the receipt. An offline `verdict: pass` means the plumbing ran, not that situation cues improve retrieval. `all.ts` also runs only this explicitly labeled Cat36 offline smoke; its other categories retain their existing, potentially paid defaults.

The primary is `all_evidence_in_top5_chunks`, not page recall or answer accuracy. All required original source spans must occur in the five production chunks actually returned. The corpus has 120 families across five domains: 160 development and 320 holdout probes. Negative probes are excluded from positive recall means and receive separate cue false-fire accounting. Do not tune on holdout or treat unreviewed fixture labels as validated capability gold.

Publishable and held-out live runs require an approved `Cat36Profile`, exact product SHA, a verified package-content hash for archive installs, matching baseline/candidate settings, configured provider credentials, and an externally enforced isolated budget covering every paid lane. Do not infer a spending cap from `BRAINBENCH_N`, concurrency, or a number written into a profile. After all prerequisites are ready:

```sh
bun eval/runner/cat36-associative-retrieval.ts \
  --profile /absolute/path/to/approved-profile.json \
  --output /absolute/path/to/new-run-output
```

Do not append `--profile` to `eval:cat36`, which explicitly selects offline mode. Missing public cue or real contextual-summary execution support blocks the corresponding live arm; a config echo or Cat26 title fallback cannot replace it. Separate source-only builds and fresh output/DB/config/HOME namespaces prevent candidate artifacts from leaking into B or C0. The live embedding cache is keyed by source/model/dimensions/construction identity and input side, with distinct construction-arm namespaces and observed hit/miss counts. A fresh clone has no warm cache; generation, reranking, judging, and cache misses can still repeat paid work.

Explicitly authorized development diagnostics can instead use the protocol's [OpenRouter operator controls](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#openrouter-development-only-pilot). Those local controls do not claim an external provider limit and always produce nonpublishable receipts. The separate [source-only experiment policies](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#source-only-development-policy) fix construction/replay stage ceilings and forbid replay chat. They do not themselves approve a dataset or authorize spending. Historical v1 requires `situation-v3`; v2 requires the exact registered `situation-v4` prompt and source-reference formatter; v3 requires `situation-v5`. The current 939 pin supplies v5 and deliberately cannot be used as a v1/v3 or v2/v4 C1 run. The [LongMemEval-M matched-runner boundary](../docs/benchmarks/2026-09-24-longmemeval-m-pilot-preregistration.md#2026-09-24-v5-matched-runner-boundary) records the same-product C0/C1 gates and keyless integration checks.

### Grounded-answer replay is a separate secondary measurement

The [grounded-answer replay](runner/cat36-grounded-answers.ts) consumes the existing retrieval run's `receipt.json`, `build.json`, and `probes.ndjson`. It leaves them unchanged and sends the answer model only the frozen question and actually returned original excerpts. Gold evidence goes only to the judge. Exact source matching rejects cue prose and inaccessible content; a fluent answer cannot make up for missing required evidence.

Start with validation only, which makes no provider calls and writes no output:

```sh
bun eval/runner/cat36-grounded-answers.ts \
  --input /absolute/path/to/existing-C1-dev-output
bun test test/eval/cat36-grounded-answers.test.ts
```

After separately approving the answer and judge budgets and configuring their external enforcement, use a `GroundedProfile` rather than a retrieval `Cat36Profile`. It names both models and output-token limits, the exact product identity matching the retrieval build, and separate `answer_budget`/`judge_budget` approvals. The judge must be `claude-haiku-5-5` (`GROUNDED_JUDGE_MODEL`), priced from the budget ledger's table; a replay judged by Haiku 4.5 before 2026-11-01 is a different judge identity and is never pooled with Haiku 5.5 verdicts; answer models use the public OpenAI, Anthropic, or Google gateway routes. The [protocol's grounded-answer section](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#replay-grounded-answers-as-a-separate-secondary-check) lists every field and provider prerequisite.

```sh
bun eval/runner/cat36-grounded-answers.ts \
  --execute --input /absolute/path/to/existing-C1-dev-output \
  --profile /absolute/path/to/approved-grounded-profile.json \
  --output /absolute/path/to/new-grounded-output \
  --answer-max-usd "$APPROVED_ANSWER_MAX_USD" \
  --judge-max-usd "$APPROVED_JUDGE_MAX_USD"
```

The explicit amounts must equal the two approved profile caps. Neither these flags nor output-token limits enforce a local dollar budget. The driver verifies product bindings before stripping ambient state, then imports the gateway under fresh recorded HOME/config/XDG/database paths. Only the approved answer/judge credentials survive; other provider, source, and database settings do not. It restores the environment even after failures. Parallel replays need separate processes.

The new `cat36-grounded-answers` receipt and `answers.ndjson` preserve original answers, token usage, raw judge responses, retries, and failures. SUT failures are misses; judge failures are excluded and keep incomplete runs nonpublishable. Failed-call usage can be unknown, and the shared judge's dollar figure is an estimate, not a billing ledger. Offline injected runs remain plumbing-only. No grounded-answer score replaces the retrieval primary, and no live result is claimed here.

### Native operation conformance and release comparison

Native operation conformance is a separate keyless replay:

```sh
bun eval/runner/cat36-operation-conformance.ts --offline --smoke
```

It calls native `search`, `query`, and `recall`, retaining their raw responses instead of imposing the raw-five primary. Offline `query` disables expansion; live operation replay retains the native default. It checks explicit cue-prose fields, original chunk text, and source-policy serialization, not answer quality or every possible paraphrase. A missing required operation blocks before paid import. Use `--surfaces search,query` only for a clearly labeled subset diagnostic. Its separate output directory contains `build.json`, `operations.ndjson`, and `receipt.json`; all offline outputs remain nonpublishable.

The all-category comparator is stricter than the legacy `all.ts` report. It requires every registered cell, complete matched probe IDs and denominators, actual feature observations where applicable, native floors, correct loaded product identity, a publishable receipt, and successful child termination. Required unsupported categories remain blocked. Cats5/8/9 need real reviewed runtime catalogs; their templates and default native baseline-only verdicts are not full release evidence. Cat34's official keyless tests and its separately budgeted semantic-delivery profile remain distinct.

Compare only collected strict receipts against the preregistered run manifest:

```sh
bun eval/runner/situation-recall-regression.ts compare \
  /absolute/path/to/frozen-run-manifest.json \
  /absolute/path/to/collected-cell-results.json
```

Every category/slice must be non-worse, with zero allowed observed decline and no lost critical known-correct case. Cat36 also targets at least a 10-point indirect recall gain with a positive family-clustered interval. A broader retrieval claim additionally requires a preregistered, multiplicity-corrected gain on an existing opportunity benchmark. Incomplete, noisy, partial, or skipped results cannot promote the feature. Preserve them rather than changing the corpus, relaxing floors, or repeating until a favorable result appears.

For a smaller existing-retrieval development check, `situation-recall-cat13b.ts --profile <file> --output <new-dir>` validates a separate native gbrain-cohort pilot; add `--execute` only after explicit budget approval and verified external caps. It preserves the 30-query, 20-page source-swamp inputs and native five-page protocol, with `token_budget: 12000`. It is not full Cat13b release coverage and does not share Cat36's exact-span primary. See the protocol's [bounded pilot instructions](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#a-bounded-existing-benchmark-pilot).

LongMemEval answer replay requires new retrieval artifacts collected with `--retain-evidence`; it will not fetch extra text to repair historical ID-only rows. `longmemeval-answers.ts --dataset <file> --rows <ndjson> --receipt <file> --adapter <name>` validates those inputs without providers. The separately approved live path uses hash-pinned models/data, fresh output and independent external answer/judge allowances. Its shared-judge grounding result is not the official LongMemEval answer-accuracy protocol; see the [replay contract](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#retain-longmemeval-evidence-before-answer-replay).

For capture itself, `--retain-evidence` also requires a fresh `--ndjson <file>`, an explicit fresh `--output <file.json>` (and its derived Markdown path), and a fresh receipt path selected by `--reports-dir <dir>`. It does not resume into old artifacts. The protocol provides a complete capture command; do not merely append the flag to an old run command. Capture may make provider calls and requires its own authorization and enforced allowance.

`situation-recall-regression.ts collect <frozen-profile.json> <native-artifact.json>` normalizes retained observations for Cats2/4/6/18/18b/24/35. It explicitly returns `release_eligible: false`; it is not the paired release decision. `situation-recall-associative.ts --profile <json> --output <fresh-dir> [--corpus <dir>]` validates the separate development recipes by default. Its live path requires `--live --allow-paid`, exact recipe/corpus review and external cap admission. See the protocol's [native collection](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#collect-retained-native-observations) and [associative replay](../docs/benchmarks/2026-09-23-situation-recall-protocol.md#exercise-separate-associative-development-recipes) contracts, including the blocked traversal and transport cases.
