# Agents working on gbrain-evals

Read [CLAUDE.md](CLAUDE.md) before any task. It is the operating guide for every agent in this repository: Codex,
Cursor, Capy, Claude Code and others. It covers the repository map, evidence rules, running and publishing work, model
selection and how to match a change to a useful test.

Model selection, in short (full rules in [CLAUDE.md, "Choose models"](CLAUDE.md#choose-models)): every new run uses the
newest frontier models in every role, always: models under test, judges, labellers and panel seats.
[frontier-models.json](eval/runner/frontier-models.json) names them, today `claude-opus-5-6`, `gemini-4-neon` and
`particle-1` under test, and `gpt-6.3-astra` as judge (`claude-opus-5-6` for OpenAI's own rows). No model judges its own
family, and particle-1 never judges a counted cell. A new judge or reader starts a new series, never mixed with old
numbers. Never use gpt-4o, gpt-4o-mini, gpt-5.4-mini or gpt-6.2-sol in a new run; Fable only in small smoke tests;
Sonnet and Haiku are under test only when the run asks about that tier. Finished and running studies, published rows,
product and competitor defaults tested as shipped, and pinned outside harnesses keep their models.

gbrain build, in short (full rules in [CLAUDE.md, "Choose the gbrain build"](CLAUDE.md#choose-the-gbrain-build)): every new run
measures gbrain's newest release tag on master at launch (`bun eval/runner/gbrain-pin.ts bump` moves the pin), an
experiment's build freezes once its counted runs start, and an older build runs only when the question is about it.

Top-level docs, in short (full rules in [CLAUDE.md, "Shape of a top-level document"](CLAUDE.md#shape-of-a-top-level-document)):
README.md, the hub pages in `docs/` and the guides in `eval/` open with what gbrain does at the commit `package.json`
pins, in present tense, and end with a `## Changelog` of how that document changed, newest first. Replace a superseded
claim instead of appending an update beside it, and add the changelog entry in the same commit.
README's current state is three parts: what gbrain does, current results, and how gbrain compares with other systems.

## Changelog

### 2026-12-23: Every new run uses the newest models in every role

The model summary now points to one list, `eval/runner/frontier-models.json`, and covers judges and panels as well as
the models under test (Garry Tan, 2026-12-23). A protocol's judge no longer stays in a new run.

### 2026-12-22: Wire anthropic:claude-opus-5-6 as the active frontier Opus model

The model summary updates the active frontier Opus model from `claude-opus-5-5` to `claude-opus-5-6` (and the primary
pair to `claude-opus-5-6` and `particle-1`, plus `anthropic:claude-opus-5-6` for active cross-family judging) for new
runs, while keeping `claude-opus-5-5` priced and routable for frozen preregistrations, historical receipts, and explicit
5.5 controls.

### 2026-12-11: Wire openai:gpt-6.3-astra as the active OpenAI frontier judge (R160)

The model summary updates the active cross-family OpenAI frontier judge example from `openai:gpt-6.2-astra` to
`openai:gpt-6.3-astra` for new runs (per Garry Tan's 2026-12-11 R160 directive), while keeping `gpt-6.2-astra` and
`gpt-6-astra` priced and routable for frozen preregistrations, historical receipts, and replays.

### 2026-12-06: Replace gpt-6.2-sol with gemini-4-neon in the active frontier roster

The model summary switches new and upcoming model-comparison runs to `claude-opus-5-5` and `gemini-4-neon` plus
`particle-1`, replacing `gpt-6.2-sol` per Garry Tan's 2026-12-06 direction. Cross-family judging (no Google model
judging `gemini-4-neon`, R138 3-family panels excluding the judge's family and Google off Neon sensitivity checks) and
all frozen/in-flight preregistrations and published rows keep their original models.

### 2026-12-01: Add gemini-4-neon to the frontier models under test

The model summary adds `gemini-4-neon` beside `claude-opus-5-5` and `gpt-6.2-sol` as a frontier model under test,
keeps `claude-opus-5-5` and `particle-1` as the first-table primary pair, and notes that no Google model judges
`gemini-4-neon`'s counted rows.

### 2026-11-21: gpt-4o and gpt-4o-mini suspended for new campaigns

The model summary adds the suspension and the per-entry model list that CI and the launch check read. Earlier history
of this file is in CHANGELOG.md.
