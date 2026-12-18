**Two comparisons no longer report a match when part of the comparison never ran.**

### Fixed

- The surface parity run now calls the result incomplete, not byte exact, when one engine was refused at setup and the other two engines match. Before this change, two matching SQL engines gave a clean byte exact verdict even though the Rust engine was never compared.
- The nightly report now marks a suite as not compared when no item was scored on both nights, and gives the item counts for each night. Before this change, a suite with the same digest but zero paired items was listed as compared, with an empty pass rate change.
