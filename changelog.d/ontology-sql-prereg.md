### New category: ontology-sql (preregistered, not yet run)

- [docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)
  preregisters a test of NVIDIA's Auto-Ontology against NVIDIA's own one-shot control and a fair agent that can run SQL,
  on WWI, BIRD Mini-Dev, FDABench-Lite and BEAVER, with two gbrain arms (gbrain alone, and gbrain on top of the schema
  agent) and a BEAM memory lane comparing Auto-Ontology's chat-history graph with gbrain. Its registry entry is
  `docs/benchmarks/preregistrations.d/ontology-sql.json`.
- `eval/runner/ontology-sql/` holds the runner, the scorer (NVIDIA's `exec_match.py`, vendored with its Apache-2.0
  notice), the statistics and a keyless CI slice on a small synthetic database.
- The metering proxy (`eval/runner/harness-metering-proxy.ts`) gains a route profile that lets NVIDIA's unmodified
  harness call Anthropic, OpenAI, Particle and Voyage through it, and a preflight refuses to start NVIDIA's harness while
  any of its model endpoints points anywhere but the proxy.
- The N2 contradiction judge and the N7 extractor follow gbrain's new default models at v0.60.786.0
  (`anthropic:claude-haiku-5-5` and `anthropic:claude-sonnet-5-5`), as their preregistrations say they do.
