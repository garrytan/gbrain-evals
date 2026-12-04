**Engine edge checks: a member's read of a rewritten page must hide private fact rows and takes on every member read path.**

### Added

- New engine edge check `member-read-hides-private`. The owner writes a page that names one member as its reader, then rewrites it. The member then reads it three ways: through an access token bound to the member, through a stdio server bound to the member, and through the owner's local preview `gbrain get <slug> --as <member>`. Each read must equal the owner's view minus private fact rows and takes, in the page text and the timeline, with no text from before the rewrite. A member the page does not name must get `page_not_found`. On gbrain master (543c719a1e, PGLite and Postgres) and on the Rust engine branch (e1fc4ed130), the token and stdio reads pass and the `--as` preview fails: it shows the private fact rows and the take.
