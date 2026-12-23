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

Earlier entries are in git history.
