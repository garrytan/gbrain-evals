### Tool bridge delegates visible tool descriptions and callability

- Wire [eval/runner/tool-bridge.ts](eval/runner/tool-bridge.ts) through gbrain's `buildVisibleToolDefs` for
  manifest-backed read tool descriptions and pass `isCallable` on `OperationContext` against the active exposed
  tool allowlist, while preserving the bridge-local `dry_run_*` tools, input schemas, and `query.expand` guard.
- Pass `exposedReadTools: GBRAIN_TOOLS` and `includeDryRunTools: false` from
  [eval/runner/ontology-sql/agent-loop.ts](eval/runner/ontology-sql/agent-loop.ts) so ontology-sql tool
  descriptions and `isCallable` match its 6-tool surface.
- Add keyless unit tests in [test/eval/tool-bridge.test.ts](test/eval/tool-bridge.test.ts) and
  [test/eval/cat8-frontier.test.ts](test/eval/cat8-frontier.test.ts) verifying uncallable tool cross-references
  are stripped, callable references remain intact, and `OperationContext.isCallable` propagates into real gbrain
  handlers.
