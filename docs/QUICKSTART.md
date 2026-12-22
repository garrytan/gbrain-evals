# Practitioner quickstart

This guide covers installation, keyless verification, offline benchmark runs, and how to launch paid evaluations in
`gbrain-evals`. For the central research question and headline empirical results, start with
[README.md](../README.md). For every published study with versioned commit permalinks, see the
[findings index](FINDINGS_INDEX.md). Everything above [Changelog](#changelog) is current as of the gbrain build this
repository installs ([the pin](gbrain-under-test.md#the-pin)).

## Prerequisites and installation

Requirements:

- [Bun](https://bun.sh/) `>= 1.4.4`
- Git
- Python 3

Install dependencies with a frozen lockfile:

```sh
git clone https://github.com/garrytan/gbrain-evals.git
cd gbrain-evals
bun install --frozen-lockfile
```

To check the pinned `gbrain` version and commit installed by this checkout, see
[docs/gbrain-under-test.md](gbrain-under-test.md#the-pin).

## Keyless verification and offline runs ($0 API)

Offline retrieval runs, corpus and link validators, scripted agent replays, and published-study recounts require no API
keys and make zero network model calls.

### 1. Offline retrieval smoke on the committed fictional corpus

Run the BM25 keyword baseline (`grep-only`) against the 240 committed fictional pages in `eval/data/world-v1/` (145
relational, 24 fuzzy, and 47 synthetic-outsider scored queries = 216 scored queries):

```sh
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --adapter grep-only
```

Expected output (writes `eval/reports/multi-adapter/receipt.json`; `X/Y` fractions count gold relevant pages found in
top-5):

```text
- grep-only ...
  relational: P@5 17.1%, R@5 62.4%, 124/261 correct (run 1)
  fuzzy: P@5 15.8%, R@5 79.2%, 19/26 correct (run 1)
  synthetic-outsider: P@5 19.6%, R@5 85.1%, 46/55 correct (run 1)
  done (0.1s).
```

### 2. Validate committed corpora, queries, links, and scorecards

```sh
bun eval/runner/validate-data.ts
bun run eval:query:validate
python3 scripts/check-links.py
bun run validate
```

`bun run validate` runs the full documentation-integrity, published-LongMemEval recount, link, query, data, scoreboard
pin-table, comparator-naming, and Regression/Capability lane checks.

### 3. Scripted agent replay ($0)

Run the deterministic scripted Cat 40 harness across the file-system, memory, and oracle arms into a temporary directory:

```sh
bun eval/runner/cat40-model-ladder.ts --scripted --arms fs,memory,oracle --out "$(mktemp -d)"
```

### 4. Offline recount of a published study

Many studies commit per-question records and deterministic recount scripts. For example, to recount every model score,
per-world split, unit cost per right answer, discordant pair, and exact McNemar p-value for the weekly held-out line
ceiling study ([2026-11-23-weekly-outcome-line.md](benchmarks/2026-11-23-weekly-outcome-line.md)):

```sh
bun eval/runner/weekly-line/results-recount.ts
bun eval/runner/weekly-line/results-recount.ts --json
bun test test/eval/weekly-line-results.test.ts
```

### 5. Full keyless unit suite and typecheck

```sh
bun run test
bun run typecheck
```

Note: `typecheck` allocates up to 8 GiB heap (`NODE_OPTIONS=--max-old-space-size=8192`); avoid running it concurrently
with sharded test runs on small machines.

## Choosing a benchmark runner

| Goal | Entry point | Guide |
|---|---|---|
| Understand adapters, categories, and scoring denominators | `eval/runner/multi-adapter.ts` and category runners | [eval/README.md](../eval/README.md) |
| Run the pinned external agent-memory benchmark harness (LongMemEval, LoCoMo10, BEAM, PrecisionMemBench) | `bun run harness:setup` and `bun run harness:cell` | [Harness quickstart](benchmarks/harness-quickstart.md) |
| Get a dev or held-out ship verdict for a gbrain change | `bun run eval:decide` | [Decision kit](decisions.md) |
| Run or verify the head-to-head scoreboard | `bun run eval:scoreboard` | [Scoreboard guide](scoreboard.md) |
| Check nightly master vs stable regression runs | Nightly runner | [Nightly gbrain check](nightly.md) |
| Pick recommended gbrain settings for a workload | Settings reference | [Settings by workload](settings.md) |
| Troubleshoot setup or reproducibility issues | Runbook | [eval/RUNBOOK.md](../eval/RUNBOOK.md) |
| Contribute a new adapter, query batch, or category | Checklist and rules | [eval/CONTRIBUTING.md](../eval/CONTRIBUTING.md) |

## Paid provider runs

A fresh clone ships **no warm embedding cache** (the default LongMemEval cache under
`eval/reports/longmemeval/embed-cache/` is local and gitignored). Read each runner's flags and cost model before
starting a paid run, and never commit API keys or private data.

Environment variable names used by paid runners (set only the providers your run needs):

| Variable | Used for |
|---|---|
| `OPENAI_API_KEY` | Default OpenAI embeddings and OpenAI answer/judge models |
| `VOYAGE_API_KEY` | Voyage embeddings and cross-encoder reranking |
| `ANTHROPIC_API_KEY` | Anthropic frontier readers and judges |
| `GEMINI_API_KEY` | Google Gemini readers, simulators, and judges |
| `PARTICLE_API_KEY` | Particle low-cost primary reader (`particle:particle-1`) |

For example, to run the default multi-adapter retrieval suite with `OPENAI_API_KEY` set:

```sh
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --queries all
```

For metered spend tracking, lease enforcement, and model-selection rules, see
[docs/budget-ledger.md](budget-ledger.md) and [CLAUDE.md](../CLAUDE.md#choose-models).

## Changelog

### 2026-12-14: Page created

Split practitioner setup, live-verified keyless commands, offline study recount instructions, runner routing, and paid
environment variable reference into a standalone quickstart document so root [README.md](../README.md) can lead with
the central research question and empirical results.
Demo [heading](README.md#no-such-heading).
