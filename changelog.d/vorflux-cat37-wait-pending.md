**Cat 37 now waits for a save that gbrain accepted but had not finished, instead of scoring it as missing.**

### Added

- When gbrain answers a save with `write_pending`, Cat 37 polls the save's receipt with `get_write_request` for up to 30 seconds. A save that then commits counts as saved. A save whose receipt ends failed, in conflict or cancelled counts as a failed save, and the message keeps gbrain's first reply.
- A save still pending after the wait is scored with a `write_pending_timeout` error that names the request, the wait and gbrain's first reply word for word.
- `--wait-pending-ms N` (or `CAT37_WAIT_PENDING_MS`) sets the wait. Zero turns the wait off.
- `--inject-pending-writes` sends each page save with `wait_ms` 0, so gbrain answers before the save is done. This is a diagnostic. A run with it is never publishable.
- The mode workers start with the runner's environment as it is after the flags are read, so a wait or injection set by a flag reaches every worker.
- The receipt lists how the wait was set and how many saves were pending, committed after the wait, failed after the wait or timed out, under `resolved_config.pending_writes`.

