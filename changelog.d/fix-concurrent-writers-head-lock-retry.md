### Fixed

- The nightly check no longer reports a harness error when the `concurrent-writers` harness's own `git commit` loses a race for HEAD to a gbrain writer. It retries that commit up to five times, only when Git says `cannot lock ref 'HEAD'`, and the nightly report shows how many retries each night needed beside the previous night's count ([docs/nightly.md](docs/nightly.md#what-the-report-shows)). A commit that never lands is still a harness error, and lost or overwritten writes still fail the trial.
