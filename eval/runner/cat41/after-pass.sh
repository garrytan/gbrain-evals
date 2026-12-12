#!/usr/bin/env bash
# Cat 41 after-pass for the agent-first operator wave, plus the Cat 40 F1/F10 check.
#
#   eval/runner/cat41/after-pass.sh <gbrain checkout> <candidate commit> [cat41 budget USD] [cat40 budget USD]
#
# Optional env vars:
#   BEFORE_DIR=<dir>            Compare against an explicit baseline directory (default: eval/reports/cat41/baseline-master-566a242).
#   REBASELINE_SAME_WINDOW=1    Re-run the Cat 41 baseline and candidate in a fresh UTC-stamped pair sharing one CAT41_USD budget.
#                               Cannot be combined with BEFORE_DIR.
#   ALLOW_SETUP_DRIFT=1         Explicitly allow cross-setup comparison when baseline models/container_resources differ (never waives missing baseline).
#   CAT41_WINDOW_TAG=<tag>      Override the UTC window suffix used with REBASELINE_SAME_WINDOW=1.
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
PUB=docs/benchmarks/2026-10-03-agent-operator

if [ "${REBASELINE_SAME_WINDOW:-0}" = "1" ] && [ -n "${BEFORE_DIR:-}" ]; then
  echo "[cat41/after-pass] Aborting at \$0 spend: REBASELINE_SAME_WINDOW=1 cannot be combined with BEFORE_DIR='$BEFORE_DIR'." >&2
  exit 1
fi

WINDOW_TAG=""
if [ "${REBASELINE_SAME_WINDOW:-0}" = "1" ]; then
  WINDOW_TAG="${CAT41_WINDOW_TAG:-$(date -u +%Y%m%dT%H%M%SZ)}"
  BASE="eval/reports/cat41/base-same-window-$SHORT-$WINDOW_TAG"
  AFTER="eval/reports/cat41/after-$SHORT-$WINDOW_TAG"
  echo "[cat41/after-pass] Starting same-window re-baseline WINDOW_TAG=$WINDOW_TAG BASE=$BASE AFTER=$AFTER"
else
  BASE="${BEFORE_DIR:-eval/reports/cat41/baseline-master-566a242}"
  AFTER="eval/reports/cat41/after-$SHORT"
fi

canonical_dir() {
  bun -e 'import { existsSync, realpathSync } from "node:fs"; import { dirname, join, resolve } from "node:path"; let cur = resolve(process.argv[1]!); const tail: string[] = []; while (!existsSync(cur)) { const p = dirname(cur); if (p === cur) break; tail.unshift(cur.slice(p.length + (p.endsWith("/") ? 0 : 1))); cur = p; } try { console.log(join(realpathSync(cur), ...tail)); } catch { console.log(resolve(process.argv[1]!)); }' "$1"
}
RESOLVED_BASE="$(canonical_dir "$BASE")"
RESOLVED_AFTER="$(canonical_dir "$AFTER")"
if [ "$RESOLVED_BASE" = "$RESOLVED_AFTER" ]; then
  echo "[cat41/after-pass] Aborting at \$0 spend: BEFORE_DIR and AFTER resolve to the same directory ('$RESOLVED_BASE')." >&2
  exit 1
fi

DRIFT_FLAGS=()
if [ "${ALLOW_SETUP_DRIFT:-0}" = "1" ]; then
  DRIFT_FLAGS+=(--allow-setup-drift)
fi

# GST-6381 #3/#6 + GST-6462 #8: check scoreable baseline, distinct paths, and setup drift BEFORE spending or building containers.
if [ "${REBASELINE_SAME_WINDOW:-0}" != "1" ]; then
  if [ ! -d "$BASE/runs" ] && [ "$BASE" = "eval/reports/cat41/baseline-master-566a242" ]; then
    mkdir -p "$BASE"
    tar xzf "$PUB/baseline-master-566a242/runs.tar.gz" -C "$BASE"
    cp "$PUB/baseline-master-566a242/"{meta.json,overhead.json} "$BASE/"
  fi
  if ! bun eval/runner/cat41-agent-operator.ts preflight-drift --before "$BASE" --after "$AFTER" ${DRIFT_FLAGS[@]+"${DRIFT_FLAGS[@]}"}; then
    echo "[cat41/after-pass] Aborting at \$0 spend: baseline '$BASE' failed preflight check (missing/unreadable meta.json, unscoreable runs/, same before/after dir, or setup drift)." >&2
    echo "[cat41/after-pass] Re-baseline in the same window with REBASELINE_SAME_WINDOW=1 (or point BEFORE_DIR=<dir>), or pass ALLOW_SETUP_DRIFT=1 for intentional cross-setup drift." >&2
    exit 1
  fi
fi

docker image inspect gbrain-evals-cat41:v1 >/dev/null 2>&1 || docker build -t gbrain-evals-cat41:v1 eval/runner/cat41

# Share one Cat 41 budget run across same-window baseline + candidate so REBASELINE_SAME_WINDOW=1 never doubles CAT41_USD.
RID="$(bun eval/runner/budget-ledger.ts open --runner cat41-agent-operator --budget-usd "$CAT41_USD" | tail -1)"
BUDGET_CLOSED=0
cleanup_budget() {
  local rc=$?
  if [ "$BUDGET_CLOSED" = "0" ] && [ -n "${RID:-}" ]; then
    bun eval/runner/budget-ledger.ts close --budget-run-id "$RID" >/dev/null 2>&1 || true
    BUDGET_CLOSED=1
  fi
  if [ "$rc" -ne 0 ] && [ -n "${WINDOW_TAG:-}" ]; then
    echo "[cat41/after-pass] Failed (exit $rc) with WINDOW_TAG=$WINDOW_TAG BASE=$BASE AFTER=$AFTER" >&2
  fi
}
trap cleanup_budget EXIT

if [ "${REBASELINE_SAME_WINDOW:-0}" = "1" ]; then
  bun eval/runner/cat41-agent-operator.ts run --gbrain "$GBRAIN@$BASE_REF" --label "base-same-window-$SHORT-$WINDOW_TAG" --repeat 3 --concurrency 4 \
    --paid --budget-run-id "$RID" --out "$BASE"
  bun eval/runner/cat41-agent-operator.ts overhead --gbrain "$GBRAIN@$BASE_REF" --out "$BASE"
  if ! bun eval/runner/cat41-agent-operator.ts preflight-drift --before "$BASE" --after "$AFTER" ${DRIFT_FLAGS[@]+"${DRIFT_FLAGS[@]}"}; then
    echo "[cat41/after-pass] Aborting before paid candidate: same-window baseline '$BASE' produced 0 scored results or failed preflight." >&2
    exit 1
  fi
fi

bun eval/runner/cat41-agent-operator.ts run --gbrain "$GBRAIN@$SHA" --label "after-$SHORT" --repeat 3 --concurrency 4 \
  --paid --budget-run-id "$RID" --out "$AFTER"
bun eval/runner/budget-ledger.ts close --budget-run-id "$RID"
BUDGET_CLOSED=1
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
