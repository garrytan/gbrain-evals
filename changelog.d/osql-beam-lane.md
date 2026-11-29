### ontology-sql BEAM lane: Auto-Ontology as a memory provider, and per-row co-judges

- The BEAM harness gains two memory providers, `ao-graph` and `ao-vector`, that run NVIDIA's Auto-Ontology
  conversation memory unmodified at a pinned commit (`bun run harness:ao install`,
  `eval/harness-provider/auto-ontology.lock.json`). Every model and embedding call must go through the metering
  proxy; the providers refuse with a typed error when an endpoint or key is unset or points elsewhere. Both fill the
  reader's context to the cell's token target (see `eval/harness-provider/CONTRACTS.md`).
- A cell can name `models.co_judge`: a second judge from another family that grades every answer beside the
  protocol judge, with its own summary block and completeness gate.
- Nine unrun cells for the ontology-sql BEAM lane (gbrain, Auto-Ontology graph and Auto-Ontology turn search, each read
  by claude-opus-5-5, particle-1 and gpt-6.2-sol at the 100K tier), with a pilot checklist in
  `eval/harness-provider/cells/ontology-sql/README.md`.
- `harness:cell plan` lists gbrain's facts extraction as unpriced when a cell names an extraction model, instead of
  leaving it out.
