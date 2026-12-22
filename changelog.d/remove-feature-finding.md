### Removed

- Feature finding is gone before it was ever released: its commands (`analyze`, `nightly-reconcile`, `weekly-synthesis` and `inventory`), its saved state, and the queue that every eval runner wrote its results to. It could show a result to someone it wasn't meant for, and could call an incomplete result clean. No finding from it was ever confirmed. Evals save the same result files as before. If you ran an eval from an unreleased version, you can delete `eval/reports/.feature-finding/`.
