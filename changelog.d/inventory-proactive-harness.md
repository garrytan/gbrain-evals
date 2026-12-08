### Added

- Keyless inventory-completeness and tail-ephemeral proactive-loading evaluation harness (`inventory-proactive-ci` and `inventory-proactive-stage0`), covering a seeded 142-page synthetic Harbor Operations corpus (stations, sensor calibration/replacements, and recent December bulletins), deterministic exact-set scorer, physical default-search ceiling verification, real `gbrain` `tail_ephemeral` vs `legacy` prompt-cache comparison over `gbrain serve --surface full`, and a 4-fault planted-bug selftest (GST-5912, GST-5804).
- Expanded BrainBench offline CI from 3 to 4 balanced shards to keep every shard under 40% of its 900 s bound.
