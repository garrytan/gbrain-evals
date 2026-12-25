# gbrain's date-filter rule: on large Postgres brains, date-filtered vector searches that hide private pages take 27% of the time

- **We learned that a speedup we first measured with a patch also holds in the gbrain you install.** On a Postgres brain of
  400,000 chunks (about 57,000 pages), direct vector searches for 20 pages with a date filter take 27% of the time they take
  without gbrain's rule, when they hide private pages as gbrain does by default for agents over MCP. It's an average over
  twelve kinds of search: eight are 3 to 13 times faster, and the other four take about as long as before. **You should**
  update gbrain if your brain is on Postgres and has about 375,000 chunks or more. The rule has been there since
  `v0.60.785.0`, we tested `v0.60.885.0`, and there's nothing to switch on.
- **We timed only the vector step,** and asked it for 20 pages. A full gbrain search asks that step for at least 50, and
  also embeds the question, searches by keyword and may rerank. **You should** expect a smaller gain for the whole search.
- **We learned that the rule also finds pages that were missed before.** When a filter keeps 1% of the pages, gbrain without
  the rule finds 67% to 73% of the 20 best pages. With it, it finds all 20. No kind of search lost any.
- **It makes no real difference for callers who may see private pages,** such as you on the command line. Their median times
  stayed within 4%.
- **This is for servers with enough memory.** Our database had 16 GB of memory for its own cache (`shared_buffers`). If the
  vector index is bigger than half of that cache, gbrain may build a second, smaller index and search that one once it's
  ready. We didn't test that. For this brain it starts when `shared_buffers` is below about 6.1 GiB, which is a server with
  about 25 GB of memory if you give Postgres a quarter. It also happens with embeddings of 2,001 to 4,000 dimensions. **You
  should** time it yourself on such a server.

Settled call: keep the rule on. It makes date-filtered vector searches faster on large brains and costs no recall.

Registered before any search: [preregistration](2026-12-23-date-filter-rule-preregistration.md).

## One example

An agent looks for something in a period that holds 1% of your pages. Here that's 569 of 56,844, and it may see 522 of them.
It wants the 20 closest.

| | Without the rule | With the rule |
|---|---:|---:|
| Median time of the vector step | 440 ms | 131 ms |
| Of the 20 best pages, found on average | 13.4 | 20 |

Without the rule, Postgres walks the vector index, which holds pages from every period, and gives up before it has found the
best ones in yours. It also stores part of the result and rereads it again and again, which Postgres calls materializing.
The rule turns that off for searches with a date limit. Postgres then goes through the 522 pages directly.

## Results

Both sides are gbrain `v0.60.885.0`. One is the release as it ships. The other has only this rule taken out. They search the
same database with the same 200 queries per row.

**An agent that can't see private pages.** Dates either have nothing to do with a page's subject or go together with it.

| The filter keeps | Dates and subject | Median, without | Median, with | Ratio [95% interval] | Top 20 found, without | Top 20 found, with |
|---|---|---:|---:|---:|---:|---:|
| 0.1% of pages | unrelated | 65 ms | 63 ms | 0.98 [0.97, 0.98] | 100% | 100% |
| 1% | unrelated | 440 ms | 131 ms | 0.30 [0.29, 0.31] | 67.0% | 100% |
| 5% | unrelated | 397 ms | 55 ms | 0.14 [0.14, 0.14] | 99.2% | 99.2% |
| 20% | unrelated | 428 ms | 34 ms | 0.08 [0.08, 0.08] | 94.6% | 94.6% |
| 50% | unrelated | 25 ms | 25 ms | 1.01 [1.00, 1.02] | 97.3% | 97.3% |
| 10%, by type and date | unrelated | 348 ms | 40 ms | 0.11 [0.11, 0.12] | 98.2% | 98.2% |
| 0.1% | related | 86 ms | 82 ms | 0.95 [0.91, 0.98] | 100% | 100% |
| 1% | related | 556 ms | 140 ms | 0.25 [0.23, 0.27] | 72.8% | 100% |
| 5% | related | 405 ms | 52 ms | 0.13 [0.12, 0.14] | 97.2% | 97.8% |
| 20% | related | 444 ms | 37 ms | 0.08 [0.08, 0.09] | 96.1% | 96.1% |
| 50% | related | 29 ms | 29 ms | 1.00 [0.99, 1.01] | 96.9% | 96.9% |
| 8%, by type and date | related | 332 ms | 43 ms | 0.13 [0.12, 0.13] | 98.8% | 98.8% |

- **All twelve together:** the median takes 0.266 of the time without the rule [0.262, 0.269]. The slowest 5% (p95) take
  0.301 [0.252, 0.329].
- **On the two 1% rows** the rule finds 33.0 points [30.4, 35.5] and 27.3 points [23.8, 30.7] more of the best pages.

**A caller who may see private pages,** with dates unrelated to the subject:

| The filter keeps | Median, without | Median, with | Ratio [95% interval] | Top 20 found, both |
|---|---:|---:|---:|---:|
| 0.1% of pages | 42 ms | 42 ms | 1.01 [1.00, 1.01] | 100% |
| 1% | 67 ms | 65 ms | 0.97 [0.96, 0.99] | 100% |
| 5% | 44 ms | 46 ms | 1.03 [1.01, 1.05] | 99.4% |
| 20% | 24 ms | 24 ms | 1.00 [0.99, 1.03] | 94.9% |
| 50% | 15 ms | 15 ms | 0.99 [0.98, 1.00] | 97.5% |
| 10%, by type and date | 32 ms | 32 ms | 1.01 [1.00, 1.03] | 97.5% |

The plan's three conditions are met: the pooled interval is entirely below 1, none of the 18 rows loses recall, and none
gets slower by the plan's measure: an interval entirely above 1.10, with at least 5 ms more at the median or 20 ms at p95.
The largest slowdown is the 5% row of the second table: 1.5 ms, or 3%.

## Setup

- **Embeddings:** none from a model. The generator makes 1,024-dimension vectors itself, so this measures the database
  search and not how well an embedding model understands your notes. **Reranker:** none. **Fact extraction:** off. **Agent
  tools:** none, because no model runs. The runner calls gbrain's own vector search directly for 20 pages. The search an
  agent calls runs that step for at least 50, and adds keyword search and more around it.
- **Brain:** 400,000 chunks on 56,844 generated pages, 10% of them private.
- **Database:** PostgreSQL 17.12 with pgvector 0.8.7 on a machine of its own with 16 processors and 64 GB of memory.
  `shared_buffers` was 16 GB, a quarter of the memory. The vector index took 3.05 GiB.
- **Searches:** 200 queries per row, once untimed and then three times timed on each side, in alternating order. None
  failed, and none ran into gbrain's 8-second limit.
- **What counts as right:** the exact 20 closest pages, worked out by brute force. gbrain's own exact search agreed on every
  query we checked, in all 18 rows.
- **What an agent sees:** by default gbrain hides private pages from agents that connect over MCP. The first table is that
  case.
- **When the rule starts:** at 375,000 chunks by Postgres's own estimate, not an exact count. gbrain reads the size of the
  brain in the background. The first date-filtered search after it starts runs without the rule.
- **What this can't show:** smaller brains, where gbrain leaves the rule off, other Postgres and pgvector versions, real
  notes, or searches that also exclude folders or cover only a small source. The [November
  study](2026-11-26-filtered-vector-material.md) covers more versions and sizes. It used a patched older release, so don't
  compare its numbers with these.
- **Evidence class:** a regression check on generated data with new random seeds. A pilot with its own queries came first
  and isn't counted.
- **Statistics:** 95% bootstrap intervals over queries. The pooled ratio is a geometric mean over the twelve rows.

## Recount

```bash
bun docs/benchmarks/2026-12-23-date-filter-rule/analyze.ts
```

It recounts every number from the 21,600 timed searches in [records](2026-12-23-date-filter-rule/records/) and fails if one
in [report.json](2026-12-23-date-filter-rule/report.json) differs. [run.json](2026-12-23-date-filter-rule/run.json) has the
builds and settings.

## Disclosures

gbrain is Garry Tan's own project.
