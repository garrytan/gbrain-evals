### Publish Live Recall Phase 2 results on stable gbrain v0.60.806.0 and refresh README across all six benchmark rows

- Adds [docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)
  and its six redacted public scorecards and blind three-family judge panel summaries under
  `docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/` measuring personal-notes recall on promoted
  `stable` `gbrain v0.60.806.0` (`754180980e9f`, 98 kept of 99 frozen tasks, schema `v348`, `v0.60.613.0` drift anchor
  dropped pre-paid under `LR_SCHEMA_MISMATCH`, shipped fail-open keyword timeouts counted per Amendment 2). All four
  models beat no-retrieval by 54.1 to 72.5 percentage points (zero tasks worse). Against same-day `grep`+`read`,
  `claude-opus-5-5` leads 86.7% vs 77.3% (+9.3 pp, grounded +12.4 pp, 33% lower answer cost per correct) and
  `particle-1` leads 64.3% vs 48.0% (+16.3 pp, grounded +14.3 pp, 36% lower answer cost per correct), while
  `gemini-4-neon` (80.6% vs 75.5%, +5.1 pp) and `gpt-6.2-sol` (67.3% vs 74.5%, -7.1 pp) show no measurable
  difference. Both cross-family judges pass blind model-panel validation (checked by a model panel, not people).
- Refreshes [README.md](README.md), [docs/README.md](docs/README.md), and [docs/disclosures.md](docs/disclosures.md) in
  present tense across all six completed README benchmark rows (Rows 1, 2, 3, 4, and 6 on promoted `stable`
  `v0.60.806.0`, and Row 5 BEAM-10M carried forward on `v0.60.793.0`), replacing superseded figures and updating each
  page's Changelog in the same commit.
