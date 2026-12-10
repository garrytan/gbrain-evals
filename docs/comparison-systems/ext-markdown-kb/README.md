# ext-markdown-kb shim

This directory runs `ext-markdown-kb` `0.23.2` (tag `v0.23.2`, commit `c0bd87c6`; copyleft, run unmodified, no vendor code copied) behind the shootout's
[shim protocol v1](../../../eval/systems/PROTOCOL.md). `ext-markdown-kb` stores notes as Markdown files and indexes them in SQLite with
full-text search and local vector search (sqlite-vec). Its documented local install needs no API key, so the recipe
configuration runs end to end without any provider call.

## What it runs

| Piece | Value |
|---|---|
| Package | pinned `ext-markdown-kb` `0.23.2`, every transitive dependency held to the vendor's own `uv.lock` at tag `v0.23.2` (commit `c0bd87c6`) through `constraint-dependencies` in `pyproject.toml`, except eight raised above it for security fixes on 2026-11-23: `aiohttp` 3.14.4, `certifi` 2026.10.19, `cryptography` 50.0.0, `httpcore2` and `httpx2` 2.12.0, `pyjwt` 2.15.0, `urllib3` 2.8.0 and `yarl` 1.25.1 |
| Prereleases | `fastmcp==4.0.0b1` and `fastmcp-slim==4.0.0b1` (`ext-markdown-kb` requires `fastmcp==4.0.0b1`), plus `opentelemetry-instrumentation` and `opentelemetry-semantic-conventions` `0.63b1` from the vendor lock. uv's default `if-necessary` prerelease mode resolves them; `prerelease = "allow"` is not needed and would pull newer betas |
| Base image | `python:3.12-slim-bookworm@sha256:54c85f3c…`, uv `0.12.3` by digest |
| Recipe embedder | FastEmbed `bge-small-en-v1.5` (384 dimensions), baked into the image at build time |
| Reranker | off. `jinaai/jina-reranker-v1-tiny-en` is the configured local model, but `reranker_enabled` defaults to `False` (`config_models.py:430`) and the vendor benchmark leaves it off |
| Common embedder | `text-embedding-3-large` at 1,536 dimensions through `ext-markdown-kb`'s LiteLLM provider, sent to `OPENAI_BASE_URL` |
| Agent surface | the vendor MCP server, `bm mcp` over stdio |

`capability.json` is the full capability record. The shim adds the `uv.lock` hash at run time and the image digest
from `SHIM_IMAGE` when the harness sets it.

## How the shim maps the protocol

The flow starts from `ext-markdown-kb`'s own LoCoMo benchmark (`benchmarks/` at tag `v0.23.2`): a converter writes one
note per session, the `bm-local` provider runs `bm project add` and `bm reindex --search --embeddings -p`, then calls
`search_notes` with `search_type="hybrid"` and JSON output over a warm `bm mcp` stdio session.

| Endpoint | What happens |
|---|---|
| `/reset` | `bm project remove <ns> --delete-notes`, then an empty directory `/data/notes/<ns>` |
| `/ingest` | writes `<source_id>.md` in the vendor converter's format: title `src-… (1:56 pm on 8 May, 2023)`, `session_date` frontmatter, a `# Chat session at …` heading and one `- **Speaker:** text` line per turn |
| `/finish` | `bm project add` on first use, then the vendor's `bm reindex --search --embeddings -p <ns>`. It reports `degraded` when the embedding summary shows errors or `bm status --json` counts fewer files than were written |
| `/retrieve` | `search_notes(query, project=<ns>, page_size=k, search_type="hybrid", output_format="json")`; k is 10 for `vendor-default` and 30 for `fixed-evidence`. Each row is one whole note, so each item cites exactly one session (`provenance_status: exact`) |
| `/delete_source` | the `delete_note` MCP tool on `<ns>/<source_id>`, then a check that the file is gone |

`ext-markdown-kb` has no reference date in search, so `query_time` is ignored and the date lives in the note text.

## Deviations from the vendor benchmark

1. Sessions arrive one at a time and are indexed at `/finish`; the vendor converts a whole dataset first.
2. Note ids use the opaque `src-…` id, and the frontmatter drops `dataset_id`, `conversation_id` and
   `session_number`, which would carry dataset identity past the sanitizer.
3. The date is rendered from the ISO `event_time` into LoCoMo's phrase format for every dataset; the vendor copies
   LoCoMo's raw string. A LoCoMo date round-trips to the same text.
4. Real-time file watching is off (`BASIC_MEMORY_INDEX_CHANGES=false`) so the warm MCP server never indexes at the
   same time as `bm reindex`. Indexing still runs only through the vendor's command.
5. The MCP session starts with the container and serves every project; the vendor starts it after the first ingest.
6. Item text is the row's `matched_chunk`, prefixed with the note title when the chunk lacks it, as the vendor's
   `assemble_context` does. The vendor's 12,000-character, 10-hit context budget is replaced by the harness packer.
7. The MCP client is written here from scratch. `ext-markdown-kb` is copyleft, run unmodified, no vendor code copied.

## Build and run

```bash
docker build -f docs/comparison-systems/ext-markdown-kb/Dockerfile -t shootout/ext-markdown-kb:0.23.2 .
docker compose -f docs/comparison-systems/ext-markdown-kb/docker-compose.yml up -d
python3 eval/systems/markdown-notes/protocol_check.py --url http://127.0.0.1:8701
```

Compose puts the shim on an internal network. Its only exits are `proxy`, a TCP relay to the metering proxy
(`PROXY_UPSTREAM`, default `host.docker.internal:8787`; calls go to `${PROXY_URL}/${PROXY_SLOT:-ext-markdown-kb}/openai/v1`), and `ingress`, which publishes the shim's port on
`127.0.0.1:${SHIM_HOST_PORT:-8701}`. The container holds a dummy `OPENAI_API_KEY`. `SHIM_CONFIG=common` switches to
the common embedder; the recipe never calls a provider. If an earlier checkout left a stack running on port 8701 under
a prior Compose project name, run `docker compose down` on that stack before starting `shootout-ext-markdown-kb`;
`eval/systems/bootstrap.sh restore` carries saved volumes across project names by logical volume key (`data`).

`protocol_check.py` is a stdlib script that drives any running shim through health, the capability record, reset,
two dated sessions, finish, dated probes, a namespace-isolation canary with a witness, delete and error shapes. Pass
`--json` to keep the full request and response transcript.

`SHIM_CONFIG=common` was checked keyless against `eval/systems/extract-first/fake_provider.py` standing in for the proxy:
every embedding request reached `OPENAI_BASE_URL` as `text-embedding-3-large` with `dimensions: 1536` and the dummy
key. Two retrieval checks fail there because hashed fake vectors fall under `ext-markdown-kb`'s 0.55 similarity floor;
that is the fake embedder, not the shim.

A keyless smoke on one real conversation (LoCoMo conversation 0 from the dataset file `memory-qa` pins, 19 sessions,
152 questions in categories 1 to 4, opaque ids, recipe configuration, `vendor-default` k=10) ingested with no errors,
indexed all 19 notes, and returned every evidence session for 90.8% of questions and at least one for 96.7%;
query p50 83 ms, p95 109 ms; ingest plus finish 30 seconds. This is a setup check run outside the harness, not a
counted result.

Timing on a 4-core machine: each `bm` CLI call costs about 5 seconds of start-up, so `/reset` takes about 6 seconds
and `/finish` about 15 seconds for a small namespace. Search over the warm MCP session took about 50 ms per query in the protocol check, after
a 1.5-second first query that loads the embedder.

## Metered smoke, 2026-10-05

The recipe makes no provider calls, so only the common configuration ran through the metering proxy during the
2026-10-05 common-config metered smoke (branch `capy/shootout-harness`, lease mode, $0.50 lease; no ledger committed
in this repo), driven by `protocol_check.py`: two dated sessions plus a canary session in a second namespace, then six
retrievals.

| Config (display label) | Checks | Requests | Input tokens | Dollars | Finish | Query |
|---|---|---|---|---|---|---|
| `ext-markdown-kb` common (2026-10-05 smoke) | 24/26 | 12 embeddings, `text-embedding-3-large` at 1,536 | 342 | $0.00004 | 18.3 to 18.7 s | 270 to 510 ms (3.9 s first query) |

No refusals and no tripwires. A follow-up probe of the failure added 3 requests (lease total $0.00006).

The two failed checks are one query, "What did Caroline sign up for in May 2023?", which returned nothing. The
pottery note scored 0.466 in vector search, under `ext-markdown-kb`'s default `semantic_min_similarity` of 0.55, and
full-text search found no match. The recipe embedder (bge-small) clears the floor on the same query. The common
configuration changes only the embedder, so the floor stays at its default; text-embedding-3-large's lower absolute
similarities mean `ext-markdown-kb` returns fewer results in that row. The report should say this rather than tune it.

## Indexing time at BEAM-10M scale, 2026-10-17

`bm reindex --search --embeddings` grows with the square of the chunk count. After embedding, `reindex_vectors` calls
`reconcile_vector_index`, whose sqlite-vec `delete_orphans` runs `DELETE FROM search_vector_embeddings WHERE rowid IN
(SELECT id FROM search_vector_chunks WHERE project_id = ? AND NOT (... search_vector_embeddings.source_hash =
search_vector_chunks.source_hash ...))`. SQLite plans it as a scan of every vector row with a correlated subquery over
the project's chunks (`EXPLAIN QUERY PLAN`: `SCAN search_vector_embeddings VIRTUAL TABLE`, `CORRELATED LIST
SUBQUERY`). It costs about 4 µs per pair, on one core, and deletes nothing on a fresh index. The outer scan covers
every project in the database, not just the one being indexed.

Keyless recipe runs on a 4-vCPU, 16 GB machine, on sessions from the 11 public BEAM-1M dev conversations in time
order (one namespace), with no CPU or memory limit on the container:

| Sessions | cl100k tokens | Chunks | File index | Embedding | Reconcile | `/finish` |
|---:|---:|---:|---:|---:|---:|---:|
| 500 | 0.55M | 8,168 | 50 s | 360 s | 269 s | 690 s |
| 2,000 | 2.34M | 50,345 | 337 s | 2,069 s | 11,668 s | 14,078 s |

Timed alone on a copy of the 500-session index, the statement took 271.6 s. The 2,000-session index also held the
500-session project's 8,168 rows, and 58,513 × 50,345 pairs at 3.96 µs match its 3 h 14 min. The product's own chunker
gives 216,040 chunks for all 9,003 sessions (10.4M tokens), so the reconcile alone projects to about 52 hours and a
BEAM-10M conversation of about 11M tokens to about 61 hours in all. The step runs only in the CLI reindex, the vendor
benchmark's command; nothing in the shim sets its cost.

The sealed S1 shard c0 (amendment A23) matches this. It wrote all 6,228 of its sessions in 9.0 hours with 0 failures.
In the 2.7 hours left before its 11-hour timeout it produced no answered row, because the question phase waits for the
reindex. The stop for the snapshot then killed the shim (exit 137). The scoreboard reports the cell as not run, with
the projected 61 hours against the 48-hour limit per conversation.

## Changelog

### 2026-12-07: coded alias in the bundle

This page and the prose, comments and descriptive fields in the Dockerfile, `docker-compose.yml`, `pyproject.toml`,
`shim.py` and `capability.json` call the Markdown notes server `ext-markdown-kb`, with its pinned release (`0.23.2`, tag
`v0.23.2`, commit `c0bd87c6`) and status (copyleft, run unmodified, no vendor code copied). The image tag is now
`shootout/ext-markdown-kb:0.23.2`, the Compose project `shootout-ext-markdown-kb` and the image's working directory
`/app/ext-markdown-kb`; the package, module and environment-variable names the vendor release itself needs are
unchanged. The keyless check's fake provider path now reads
`eval/systems/extract-first/fake_provider.py`, where that file lives. `uv.lock` stays at `90b883f1`; `capability.json`
moves from `4e95f8ef` to `ee6f886b`, so rows measured before this change no longer pass `q1/reuse-check` and a new Q1
wave would re-measure them. Earlier published rows keep the hashes they recorded.

### 2026-11-23: security fixes in the lock

`aiohttp` 3.14.1 to 3.14.4, `certifi` 2026.6.17 to 2026.10.19, `cryptography` 49.0.0 to 50.0.0, `httpcore2` and `httpx2`
2.9.1 to 2.12.0, `pyjwt` 2.13.0 to 2.15.0, `urllib3` 2.7.0 to 2.8.0 and `yarl` 1.24.2 to 1.25.1, raised in
`constraint-dependencies` and relocked with the Dockerfile's uv 0.12.3. uv also adds `httpx2-jsfetch`, which installs
only on Emscripten. It is the same change [gbrain-evals#433](https://github.com/garrytan/gbrain-evals/pull/433) made to
the shim in `eval/systems/markdown-notes`, and the new lock is byte-identical to that shim's. `uv.lock` moves from
`e1a14a19` to `90b883f1`. Earlier campaigns ran on the old lock, and their published rows keep the hash they recorded;
runs started after this change record the new one.

### 2026-10-17: indexing time at BEAM-10M scale

Measured the reindex at 500 and 2,000 sessions and traced its superlinear growth to the product's vector reconcile
(section above). No shim or configuration change.

### 2026-10-05: metered smoke
Common configuration measured through the metering proxy; compose sends calls to the proxy slot
`/<PROXY_SLOT>/openai/v1`.


### 2026-10-05: first version
Recipe configuration passes all 26 protocol checks keyless inside the sandboxed compose stack, with egress blocked.
