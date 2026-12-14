**Cat 9 now checks that a page stays findable by keyword after you tag it.**

### Added
- The free scenario `a1-guard-tag-01` tags a page twice, first with a new tag and then with a tag another page already has, and searches by keyword after each step.
- It passes on gbrain 0.60.737.0 and 0.60.847.0.
- It fails on a local build changed so that a tag write drops the page from the keyword index, so it catches that class of bug.
