- **New model comparisons test Claude Opus, Gemini Neon and GPT Astra equally.** Each gets the same questions and the
  same repeats, with `particle-1` as the low-cost model. Astra judges the others and Opus judges Astra's answers. The
  default lists for Cat 8, Cats 37 to 39, T0, live recall, the workload suites, the save-notes test and the
  multi-evidence dev loop now read one shared list, so none can leave a model out. Cat 8 can run Astra, Cat 37 and the
  workload suites pick a judge per model, and the whole-history reader knows Astra's context window. Finished and
  running studies and the nightly check are unchanged.
