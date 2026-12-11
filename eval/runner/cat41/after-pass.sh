#!/usr/bin/env bash
# Cat 41 after-pass for the agent-first operator wave, plus the Cat 40 F1/F10 check.
#
#   eval/runner/cat41/after-pass.sh <gbrain checkout> <candidate commit> [cat41 budget USD] [cat40 budget USD]
#
# Runs from the gbrain-evals repository root. Needs Docker, ANTHROPIC_API_KEY and
# OPENAI_API_KEY, and the candidate commit pushed to GitHub (the docs tasks read
# raw.githubusercontent.com/garrytan/gbrain/<commit>/, the fresh install runs
# `bun install -g github:garrytan/gbrain#<commit>`). Spend observed for the
# baseline: about $16 (Cat 41) and $32 per Cat 40 build (two builds run).
set -euo pipefail
GBRAIN="${1:?gbrain checkout path}"
SHA="$(git -C "$GBRAIN" rev-parse "${2:?candidate commit}")"
CAT41_USD="${3:-40}"
CAT40_USD="${4:-45}"  # per Cat 40 build
SHORT="${SHA:0:7}"
BASE_REF=566a242a6cf538396e89093370c784065690df00
BASE="${BEFORE_DIR:-eval/reports/cat41/baseline-master-566a242}"
AFTER="eval/reports/cat41/after-$SHORT"
PUB=docs/benchmarks/2026-10-03-agent-operator
DRIFT_FLAGS=()
if [ "${ALLOW_SETUP_DRIFT:-0}" = "1" ]; then
  DRIFT_FLAGS+=(--allow-setup-drift)
fi

# GST-6381 #3/#6: check setup drift BEFORE spending or building containers unless re-baselining in the same window.
if [ "${REBASELINE_SAME_WINDOW:-0}" != "1" ]; then
  if [ ! -d "$BASE/runs" ] && [ "$BASE" = "eval/reports/cat41/baseline-master-566a242" ]; then
    mkdir -p "$BASE"
    tar xzf "$PUB/baseline-master-566a242/runs.tar.gz" -C "$BASE"
    cp "$PUB/baseline-master-566a242/"{meta.json,overhead.json} "$BASE/"
  fi
  if ! bun eval/runner/cat41-agent-operator.ts preflight-drift --before "$BASE" ${DRIFT_FLAGS[@]+"${DRIFT_FLAGS[@]}"}; then
    echo "[cat41/after-pass] Aborting at \$0 spend: baseline '$BASE' drifts from current Cat 41 models/container_resources." >&2
    echo "[cat41/after-pass] Re-baseline in the same window with REBASELINE_SAME_WINDOW=1 (or point BEFORE_DIR=<dir>), or pass ALLOW_SETUP_DRIFT=1 to explicitly allow cross-setup comparison." >&2
    exit 1
  fi
fi

docker image inspect gbrain-evals-cat41:v1 >/dev/null 2>&1 || docker build -t gbrain-evals-cat41:v1 eval/runner/cat41

if [ "${REBASELINE_SAME_WINDOW:-0}" = "1" ]; then
  BASE="eval/reports/cat41/base-same-window-$SHORT"
  BASE_RID="$(bun eval/runner/budget-ledger.ts open --runner cat41-agent-operator --budget-usd "$CAT41_USD" | tail -1)"
  bun eval/runner/cat41-agent-operator.ts run --gbrain "$GBRAIN@$BASE_REF" --label "base-same-window-$SHORT" --repeat 3 --concurrency 4 \
    --paid --budget-run-id "$BASE_RID" --out "$BASE"
  bun eval/runner/budget-ledger.ts close --budget-run-id "$BASE_RID"
  bun eval/runner/cat41-agent-operator.ts overhead --gbrain "$GBRAIN@$BASE_REF" --out "$BASE"
fi

RID="$(bun eval/runner/budget-ledger.ts open --runner cat41-agent-operator --budget-usd "$CAT41_USD" | tail -1)"
bun eval/runner/cat41-agent-operator.ts run --gbrain "$GBRAIN@$SHA" --label "after-$SHORT" --repeat 3 --concurrency 4 \
  --paid --budget-run-id "$RID" --out "$AFTER"
bun eval/runner/budget-ledger.ts close --budget-run-id "$RID"
bun eval/runner/cat41-agent-operator.ts overhead --gbrain "$GBRAIN@$SHA" --out "$AFTER"
bun eval/runner/cat41-agent-operator.ts gate --before "$BASE" --after "$AFTER" ${DRIFT_FLAGS[@]+"${DRIFT_FLAGS[@]}"} --out "$AFTER/gate.json" || GATE_FAILED=1

# Cat 40 F1/F10 check. Amendment 2026-10-04: the baseline build is rerun in the same window right before the
# candidate, because gpt-5.4-mini's behavior moved by 13 points between two runs of the same baseline code six hours
# apart on 2026-10-03 (f1f10-instruction-ab/). The decision rule compares against this same-window baseline.
cat40() { # label ref
  # Slot brains are built by their own step (cat40 v0.10.15+); it is a no-op when the snapshots exist.
  bun eval/runner/cat40-model-ladder.ts --build-slots --gbrain-repo "$GBRAIN" --gbrain-ref "$2" --slots 5 --slot-build-allowance-usd 2 \
    --budget-usd 10 --out "eval/reports/cat40/aow-f1f10-slots-${2:0:7}"
  bun eval/runner/cat40-model-ladder.ts --models gpt-5.4-mini,gpt-5.4,claude-sonnet-4-6 --arms gbrain \
    --gbrain-label "$1" --max-tool-chars 100000000 --transcripts --slots 5 \
    --gbrain-repo "$GBRAIN" --gbrain-ref "$2" --repeat 2 --budget-usd "$CAT40_USD" --concurrency 6 --judge none \
    --out "eval/reports/cat40/aow-f1f10-$1"
}
cat40 "base-same-window-$SHORT" 566a242a6cf538396e89093370c784065690df00
cat40 "after-$SHORT" "$SHA"
bun eval/runner/cat40/analyze.ts "eval/reports/cat40/aow-f1f10-base-same-window-$SHORT/results.jsonl" "eval/reports/cat40/aow-f1f10-after-$SHORT/results.jsonl" \
  --md "eval/reports/cat40/aow-f1f10-after-$SHORT/analysis-before-after.md"
bun eval/runner/cat40/types-filter.ts "eval/reports/cat40/aow-f1f10-base-same-window-$SHORT=baseline-same-window" "eval/reports/cat40/aow-f1f10-after-$SHORT=candidate" \
  --md "eval/reports/cat40/aow-f1f10-after-$SHORT/types-filter.md"

echo "Cat 41 gate: $AFTER/gate.json (exit ${GATE_FAILED:-0}); Cat 40: eval/reports/cat40/aow-f1f10-after-$SHORT/analysis-before-after.md"
exit "${GATE_FAILED:-0}"
