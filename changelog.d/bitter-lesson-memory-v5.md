### Added bitter-lesson-memory keyless benchmark harness and power simulator

- Adds the keyless `bitter-lesson-memory` category (`eval/generators/bitter-lesson-memory-gen.ts`,
  `eval/runner/blm/*`, and `test/eval/bitter-lesson-memory.test.ts`) to test the claim from Arjun Kumar's
  [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)
  (Hatchery, 2026-12-02) comparing raw transcript search against compiled memory at matched turn and
  normalized evidence budgets across eight memory strata (S1-S8).
- Extends `eval/runner/cat40/loop.ts`, `eval/runner/systems/file-agent.ts`, and
  `eval/runner/systems/gbrain-agent.ts` with opt-in shared-prefix `prompt_cache_key`, symmetric
  `tool_choice: 'auto'` wrap-up turns, normalized delivery traces, and `BLM_F6_POSTURE` while keeping
  existing callers unchanged.
- Registers `bitter-lesson-memory-ci` in `eval/registry.ts` and `eval/runner/brainbench-shard-weights.json`
  and adds `eval/runner/blm/power-sim.ts` for clustered empirical power and minimum-detectable-difference
  tables across 24-world, 36-world, and 12-world capability-scaling designs.
