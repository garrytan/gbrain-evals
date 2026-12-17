### Fixed

- The memory-qa v2 `ChatClient` in [eval/runner/memory-qa/qa-v2.ts](eval/runner/memory-qa/qa-v2.ts) now writes each cached reply through a temporary file and a rename, so a killed run or a full disk can no longer leave a torn file under the cache key. On read it treats a file that is not valid JSON, or is not an object with a string `text`, as a miss: it calls the provider again and rewrites the entry. Before, a torn file threw `SyntaxError` on every later run that hit the key, and a `null` or text-less entry replayed as a cached empty answer (Fixes #268).
