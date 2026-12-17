### Fixed

- Exported `readCachedReply` and `writeCachedReply` in [eval/runner/memory-qa/qa-v2.ts](eval/runner/memory-qa/qa-v2.ts) and wired them into `ChatClient.chat()` so response cache reads parse and validate the reply shape inside `try/catch` (treating missing, empty, truncated, or malformed cache files as cache misses while preserving legacy entries lacking optional metadata fields) and cache writes persist atomically via a unique sibling temporary file and `renameSync` with best-effort temp cleanup on failure (Fixes #268; related: #845 by @kvnloo).
