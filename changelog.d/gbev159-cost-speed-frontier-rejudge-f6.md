### Re-judge cost-and-speed answers with a frontier judge and add a GBRAIN_F6=1 row

- [eval/runner/cs1-rejudge.ts](eval/runner/cs1-rejudge.ts) and [eval/runner/cs1-load.ts](eval/runner/cs1-load.ts) add
  a resumable cross-family `gemini-4-neon` re-judge runner and `--verdicts` loader option with `prompt_sha256`
  verification, fail-closed missing/mismatched verdict checks and non-STOP finish rejection, covered by keyless tests in
  [test/eval/cs1-rejudge.test.ts](test/eval/cs1-rejudge.test.ts).
- [eval/systems/gbrain-defaults/shim.py](eval/systems/gbrain-defaults/shim.py) fixes `retrieve()` under
  `GBRAIN_F6=1` so rank-1 saved facts from `top_fact` and fact-row provenance fields carry through cleanly, covered
  by [test/eval/gbrain-defaults-f6.test.ts](test/eval/gbrain-defaults-f6.test.ts).
- [eval/runner/q1/cells/cs1.ts](eval/runner/q1/cells/cs1.ts),
  [eval/runner/q1/cells/cs1-cells.json](eval/runner/q1/cells/cs1-cells.json) and
  [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) add the `cs1.gbrain-defaults.f6-extract`
  addon, pilot and capacity cells for `GBRAIN_F6=1` Arm P (`search.query_facts_block`).
- [docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
  publishes the frontier-judged rankings across all 3,200 saved November 24 answers plus 400 counted
  `gbrain-defaults-f6` answers on `gbrain v0.60.791.0` (lifting Opus from 73.5% to 94.0% and `particle-1` from
  70.5% to 93.0%, with 97.2% / 96.6% on the 177 bulk-extracted questions versus 69.6% / 65.2% on the 23 post-build
  held-back questions), with verdicts, counted archive and offline recount script under
  [docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/).
