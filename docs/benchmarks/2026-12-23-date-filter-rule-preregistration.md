# Preregistration: gbrain's faster date-filtered search, as shipped

Registered 2026-12-23, before any pilot or counted search. Registry: [preregistrations.d/date-filter-rule-rerun.json](preregistrations.d/date-filter-rule-rerun.json).

On large brains, Postgres sometimes stores part of a search's result and rereads it many times (it "materializes" it), which makes date-filtered vector searches slow. The [November 26 study](2026-11-26-filtered-vector-material.md) patched gbrain to switch that off and found those searches several times faster. gbrain now ships that as a rule for brains of about 375,000 chunks and up. This run measures the rule in the shipped product. It starts a new series and never shares a table or a trend line with the November numbers.

## Question

On a large brain, how much faster are date-filtered vector searches because of gbrain's shipped rule, and does it cost any recall?

## Public lesson

- **If it holds:** We learned that one Postgres setting, switched off only for date filters on large brains, makes those searches several times faster and loses nothing. You should get it by updating gbrain.
- **If it doesn't:** We learned that a speedup measured with a patch didn't carry over to the product. You should measure what you ship.

## Evidence class

Regression check on a generated brain with new random seeds. The generator is the one the November study used.

## Build and data

- **gbrain:** the newest gbrain release when the counted run starts. Its tag and commit are added below as a dated amendment before the first counted search.
- **No arm for the previous release.** `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`) already ships the same rule. The question is what the rule does, so the comparator is the same build without it.
- **Brain:** gbrain's own latent generator, 400,000 chunks with 1,024 dimensions, 10% of pages private. Seeds 29817 (brain), 29818 (dates and types) and 29819 (queries).
- **Why 400,000 and not 375,000:** the rule reads Postgres's own estimate of the number of chunks. At exactly 375,000 the estimate can land just below the threshold and leave the rule off.
- **Database:** PostgreSQL 17 with pgvector 0.8.7, `pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd`, on a machine of its own.
- **Runner:** `eval/runner/filtered-vector/run.ts`, counted by `recount.ts --rule-rerun`, which applies the decision rule below and leaves it undecided if a planned cell is missing.

## Arms

| Arm | In the raw files | What it is |
|---|---|---|
| `shipped` | T | the release as it ships, with the rule |
| `rule-removed` | C | the same release with that one rule taken out; the comparator |

Both arms search the same database with the same query vectors, in alternating order.

## Metric and denominator

- **Searches:** date filters that keep 0.1%, 1%, 5%, 20% and 50% of pages, and a type filter (20%) with a date filter (50%), top 20. Each runs with dates independent of the content and with dates clustered by content.
- **Callers:** an untrusted caller, who can't see private pages, in both settings (12 cells). A trusted caller in the independent setting (6 cells), where November found no effect.
- **Repeats:** 200 queries per cell. Each runs once untimed per arm, then three times timed.
- **Primary:** the pooled p50 time of the 12 untrusted cells, `shipped` divided by `rule-removed`. It's a geometric mean over cells with a 95% bootstrap interval over queries.
- **Also reported:** p95, each cell on its own, the trusted cells, and recall of the true top 20 pages against an exact search.
- **Failures:** a search that errors stays in the data as one that found nothing, and errors are reported. If more than 1% of an arm's searches in a cell error, that cell is invalid and the rule isn't decided. A search that runs out of gbrain's 8-second limit is kept, with whatever it returned.

## Decision rule

The rule holds up if all three are true:

- the pooled p50 interval of the 12 untrusted cells is entirely below 1;
- every one of the 18 cells is safe on recall: the interval of the paired difference stays above -1 point;
- no cell regresses: none has a p50 interval entirely above 1.10 with at least 5 ms added, or a p95 interval entirely above 1.10 with at least 20 ms added.

There is one primary comparison, so no correction. In November, 200 queries per cell gave intervals a few percent wide, so differences under about 5% are written as "no difference we could measure".

## What each outcome changes

| If it wins | If it loses | If inconclusive |
|---|---|---|
| gbrain's README shows the new speedup in place of the November one | the README drops the speedup, and a gbrain issue gets the cells and plans that show why | the README says the rule makes no measurable difference |

## Pilot per arm

The same machine and brain, two filters (1% and 20% of pages), 20 queries, a different query seed (39819). It passes when `shipped` runs date-filtered searches with materialization off, `rule-removed` runs them with it on, and gbrain's own exact search agrees with the runner's on every checked query. Pilot searches aren't counted.

**One known exception:** gbrain reads the size of the brain in the background, so the first date-filtered search after it starts runs without the rule. The untimed searches absorb that. For the same reason there are no measurements straight after a restart: that first search is the same in both arms.

## Judge check

Not needed: no model runs at all.

## Interim look

None. The cells, queries and repeats are fixed.

## Budget

No model or embedding calls: the generator makes the vectors itself, and the registry lists it as `bench:latent`. The run needs one rented machine for a few hours.

## Disclosures

gbrain is Garry Tan's own project.

## Amendments

### 2026-12-24, before any pilot or counted search: newest release

- **gbrain is now `v0.60.885.0` (`cd4bc5aa8e69f8582fc33ed39bed84f76e8088c2`),** the newest release today. It replaces `v0.60.884.0`, named below. No file of its search code differs between the two.
- **Same brain, loaded afresh.** The pilot, the untrusted cells and the trusted cells each load the generated brain into a new database on the same machine, with the same seeds. After each load's searches, gbrain's own check of the index is read and saved. All three have to say that the full index stays in use.
- **Memory:** a 64 GB machine shows Postgres slightly less than that, so half of `shared_buffers` is a little under 8 GB, not at least 8 GB as written below. The full index, about 3 GB, still fits well inside it.

### 2026-12-23, later that day, before any pilot or counted call: newer release

- **gbrain is now `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`).** It came out before this benchmark's first call and replaces `v0.60.883.0`, named below. The date-filter rule and the vector search code are the same as in `v0.60.883.0`.

### 2026-12-23, before any pilot or counted search: exact version, and which index is measured

- **gbrain:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`). If a newer release comes out before the first counted search, another dated amendment names it.
- **Server settings:** the same as in [November](2026-11-26-filtered-vector-material-preregistration.md), with `shared_buffers` at 25% of the machine's memory. The machine has at least 64 GB.
- **Which index:** this release adds a second, half-precision vector index when the full one takes more than half of `shared_buffers`. Here the full index is about 3 GB and half of `shared_buffers` is at least 8 GB, so gbrain keeps searching the full index, and that's what this run measures. The manifest records both sizes, and the run isn't counted if gbrain's own check says otherwise. The results won't say anything about servers small enough to get the half-precision index.
