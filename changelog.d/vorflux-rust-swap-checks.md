**New keyless checks for the opt-in Rust swap, in `eval/runner/rust-swap-checks.ts`.**

### Added

- `addon-matches-build` recomputes the Rust engine build identity from the `rust/` tree of the gbrain under test and fails when the loaded addon was built from different code. A stale addon can no longer pass a Rust check for a build it does not belong to.
- `backup-roundtrip` saves five invented pages in a Rust brain, backs it up, restores the archive into a new brain and reads every page back in a fresh process.
- `older-format-restore` restores a pinned Rust backup made at store format 7 (`eval/data/rust-swap/format-7.gbrain-backup`, recorded with its sha256 in `eval/data/rust-swap/MANIFEST.json`) and expects the restored store at the current format with its page readable. It fails on a build that refuses an older archive.
- `zero-row-readiness` feeds gbrain's swap readiness evaluator a status document that is clean except for zero compared writes, zero compared reads, no read operation, or zero fingerprinted fact rows, and expects NOT READY for each. Zero bench pairs and zero applied follower rows are recorded but not asserted, because neither gates the swap by design.
- `oneshot-put-coverage` turns on shadow compare for every write on a throwaway local Postgres brain, runs five one-shot `gbrain put` commands, and fails while none of them is compared or when a compared put differs.
- `save-pause-10k` seeds 10,000 invented pages in a Rust brain and times 210 more saves. It fails when any save takes over 0.5 s. That limit is a proposal, and the output says so. It runs only when `--only` names it, because the seeding takes about 13 minutes.
- `eval/registry.ts` classifies `rust-swap-checks.ts` and the existing `engine-edge-checks.ts` as helpers, so the registry test passes on this branch.
