### Tests run against gbrain v0.60.883.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.841.0 (`1798513af`) to v0.60.883.0
  (`d3c2ea076`), gbrain's newest release on 2026-12-23, 42 releases and 373 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- The new gbrain starts each search result's text with a line such as `[observed 2026-03-05]`
  (`search.evidence_date_header`, on by default since v0.60.872.0). The memory question-answering harness holds it off
  with the three defaults it already held, and `--gbrain-defaults` or `--pin search.evidence_date_header=true` runs it
  on. The Cat 36 original-text check reads past the line.
- Cat 39 asks a deletion receipt for every swept table the brain has. gbrain's `chunk_fts` exists only on Postgres, and
  the keyless run uses PGLite.
- The handoff-bus call log knows the tool parameters gbrain added since v0.60.841.0, and
  `eval/regression/situation-recall-v1.json` names Cat 33's new model pair in a dated amendment.
