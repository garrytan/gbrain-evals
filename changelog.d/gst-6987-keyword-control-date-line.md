### Fixed

- The keyword and title-prefix control (`eval/suites/directness-correctness/keyword-control.ts`) no longer copies gbrain's `[observed DATE]` line as its answer. gbrain puts that line first in each search result by default since 0.60.872.0, so `--strict` failed all 11 answer checks on gbrain 0.60.879.0 although search found every page and leaked nothing. The answer builder now skips that one line, only when it opens the result; the scorer, expected facts, questions and search checks are unchanged (GST-6987).
