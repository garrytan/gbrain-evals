# Stage-0 OpenClaw Prefix-Churn Audit

## Takeaways

- **We learned that pinned `gbrain` `createGBrainContextEngine().assemble()` mutates `systemPromptAddition` byte-for-byte on 36.1% of consecutive LLM steps (66/183) across realistic active OpenClaw conversations, including 36.4% of same-turn tool-call steps (32/88).** Under an exact serialized longest-common-prefix (LCP) cache model, keeping dynamic blocks inside `systemPromptAddition` ahead of chat history produces **3.77x** as many pooled uncached input tokens (per-scenario range 1.18x–6.40x; 1.69x pooled across the other 3 active scenarios excluding `deep-tool-chain-burst` at 6.40x) (**1.89x** effective input tokens at a 90% cached-read discount; **80.1%** vs **94.7%** cache hit rate) compared to **Layout A (tail-ephemeral)** placing dynamic blocks after all conversation messages, and **2.73x** uncached (**1.68x** effective; **92.7%** cache hit rate) compared to **Layout B (turn-start memoized, stripped on the next turn)**. **Phase 2 verdict: GO.**
- **We learned that `reflex_addition` is the single largest source of prefix churn (57 of 66 mutated steps; 53 sole-cause mutations), compounded by mid-turn tool-loop pointer suppression and one-shot notice removal — and that tail-ephemeral placement outperforms turn-start stripping.** When an agent fetches a brain page mid-turn and the tool result includes the page slug, `priorContextText` immediately suppresses that pointer on the very next tool-loop step inside the same user turn. Mid-session one-shot notices (`pressureNotice`) mutate the system prefix when they appear and mutate it a second time when they vanish on the next step, while step-0 one-shot notices (`learned`, `atRisk`, `backupNote`) mutate the prefix once on step 1 when they vanish. Comparing the two physically valid linear-prefix layouts shows Layout A (tail-ephemeral: 91271 uncached tokens) beats Layout B (turn-start stripped: 125954 uncached tokens) because stripping a mid-prompt attachment on Turn t+1 invalidates Turn t's tool history. **You should move `reflexAddition`, dynamic `Live Context`, and one-shot notices out of the leading system prefix into a concise tail-ephemeral attachment after conversation messages.**
- **What stayed quiet, trade-off on zero-churn chat, and scope boundary:** On the single-hour, zero-entity, zero-one-shot control conversation (`quiet-general-chat-control`), `systemPromptAddition` mutated on **0.0%** of transitions (0/25), confirming that the hour-precision clock fix already keeps quiet single-hour sessions byte-identical. In that zero-churn regime, keeping `Live Context` cached in the prefix beats re-sending it uncached on every turn (0.60x uncached multiplier, 0.84x effective input multiplier), which argues for keeping Phase 2's ephemeral per-turn attachment concise and omitting unchanged fields. This Stage-0 audit executes zero live LLM requests and uses an analytical prefix-cache model; flipping any default to `frozen_prefix` still requires a paired native-trace evaluation measuring live provider `cache_read_input_tokens`, time-to-first-token, and answer quality.

## Provenance & Method

- **Measured build:** `gbrain v0.60.809.0` (pin `github:garrytan/gbrain#2006bf8fa90e10c44f173e8a0519f7d5f7966708`)
- **Runner:** [eval/runner/openclaw-prefix-churn.ts](../../../eval/runner/openclaw-prefix-churn.ts) (deterministic keyless replay against real `createGBrainContextEngine().assemble()`, in-process PGLite brain, and local resolve IPC socket; zero network or model calls)
- **Token counter:** `cl100k_base` (reused from [eval/runner/transcript-context-metrics.ts](../../../eval/runner/transcript-context-metrics.ts))
- **Parser round-trip integrity:** 0 failures across 213 assembled steps (100% byte-exact attribution)
- **Analytical cache model assumptions (exact serialized LCP):** Static host system prompt + tool schemas = 2500 tokens (sensitivity also reported at 0 tokens). Both candidate layouts keep static host prompt, core memory, and settled compaction checkpoints ahead of chat history and invalidate honestly on compaction or core-memory/checkpoint edits. **Layout A (tail-ephemeral, primary):** `[FrozenPrefix] || [AllMessagesSoFar] || [Dynamic_t]` — prior messages stay cached across every warm step, while `Dynamic_t` is uncached at the tail on every step. **Layout B (turn-start memoized, stripped next turn):** `[FrozenPrefix] || [PriorTurnsHistory] || [Dynamic_t] || [CurrentTurnMessages]` — `Dynamic_t` stays cached across same-turn tool steps, but stripping `Dynamic_{t-1}` at Turn t invalidates Turn t-1's messages once.

## Per-Scenario Prefix Churn & Cache Impact

| Scenario | Role | Turns | LLM Steps | Mutated Transitions | Prefix Churn | Cross-Turn Churn | Same-Turn Tool Churn | Legacy Hit | Layout A Hit (Tail) | Layout A Uncached Mult (Eff.) | Layout B Uncached Mult (Turn-Memo) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `entity-heavy-research-tool-loops` | Active | 25 | 41 | 16/40 | 40.0% | 25.0% | 62.5% | 91.9% | 93.1% | 1.18x (1.07x) | 1.33x (1.11x) |
| `multi-hour-workday-calendar-tasks` | Active | 28 | 37 | 24/36 | 66.7% | 59.3% | 88.9% | 84.1% | 91.5% | 1.88x (1.38x) | 2.02x (1.42x) |
| `long-coding-session-compaction-pressure` | Active | 26 | 39 | 9/38 | 23.7% | 20.0% | 30.8% | 79.0% | 88.3% | 1.79x (1.41x) | 1.18x (1.11x) |
| `deep-tool-chain-burst` | Active | 20 | 70 | 17/69 | 24.6% | 36.8% | 20.0% | 78.4% | 96.6% | 6.40x (2.26x) | 4.19x (2.01x) |
| `quiet-general-chat-control` | Control | 22 | 26 | 0/25 | 0.0% | 0.0% | 0.0% | 95.6% | 92.7% | 0.60x (0.84x) | 0.60x (0.84x) |
| **Active aggregate (4 scenarios)** | **Active** | **99** | **187** | **66/183** | **36.1%** | **35.8%** | **36.4%** | **80.1%** | **94.7%** | **3.77x (1.89x)** | **2.73x (1.68x)** |
| *Zero-static-base sensitivity (active, base=0)* | *Sensitivity* | 99 | 187 | 66/183 | 36.1% | 35.8% | 36.4% | 73.7% | 93.7% | 4.21x (2.16x) | 2.92x (1.86x) |

## Mutation Attribution by Component (Active Scenarios)

Multiple components can mutate on the same step, so component counts can exceed total mutated transitions. *Sole-cause* counts steps where only that component changed; *Earliest divergence* counts steps where that component held the first differing byte in `systemPromptAddition`.

| Top-Level Component | Mutations | Rate (of all active transitions) | Sole-Cause Mutations | Earliest Divergence |
|---|---:|---:|---:|---:|
| `live_context` | 8 | 4.4% | 7 | 8 |
| `openclaw_core_lane` | 4 | 2.2% | 2 | 4 |
| `checkpoint_block` | 1 | 0.5% | 0 | 1 |
| `memory_addition` | 0 | 0.0% | 0 | 0 |
| `reflex_addition` | 57 | 31.1% | 53 | 53 |
| `backup_note` | 1 | 0.5% | 0 | 0 |

### Sub-Component Detail (Active Scenarios)

| Sub-Component | Mutations | Rate | Sole-Cause | Earliest Divergence |
|---|---:|---:|---:|---:|
| `live_context` | 8 | 4.4% | 7 | 8 |
| `openclaw_core_memory` | 1 | 0.5% | 0 | 1 |
| `openclaw_core_learned` | 1 | 0.5% | 0 | 1 |
| `openclaw_core_at_risk` | 1 | 0.5% | 0 | 0 |
| `openclaw_core_pressure` | 2 | 1.1% | 2 | 2 |
| `checkpoint_block` | 1 | 0.5% | 0 | 1 |
| `memory_addition` | 0 | 0.0% | 0 | 0 |
| `reflex_addition` | 57 | 31.1% | 53 | 53 |
| `backup_note` | 1 | 0.5% | 0 | 0 |

### Live Context Mutation Causes (Active Scenarios)

| Cause | Count |
|---|---:|
| `hour_rollover` | 3 |
| `calendar_transition` | 5 |
| `calendar_staleness` | 0 |
| `tasks_change` | 2 |
| `location_change` | 0 |
| `other` | 0 |

## Phase 2 Go/No-Go Verdict

- **Verdict:** **GO** (pre-defined GO bar: active prefix mutation rate >= 20.0% OR uncached input-token multiplier >= 1.50x)
- **Rationale:** Across 4 realistic active OpenClaw conversations (183 consecutive LLM step transitions), systemPromptAddition mutated byte-for-byte on 36.1% of steps (66/183), including 36.4% of same-turn tool-loop steps (32/88). Under the exact serialized longest-common-prefix cache model, legacy placement causes 3.77x as many uncached input tokens (1.89x effective input tokens at a 90% cached-read discount) versus tail-ephemeral frozen-prefix placement (2.73x uncached / 1.68x effective versus turn-start memoized placement stripped on the next turn), clearing the pre-defined GO gate (>=20% mutation rate or >=1.50x uncached multiplier). Dominant churn driver: reflex_addition.
- **Recommended Phase 2 engineering priorities:**
  - Move reflexAddition off systemPromptAddition into a tail-ephemeral per-step attachment after conversation messages (drove 57/66 mutated steps; within-turn tool-loop churn is 36.4%). Tail placement outperforms stripping a turn-start attachment on the next turn because stripping mid-prompt invalidates the previous turn's tool history.
  - Relocate dynamic Live Context (hourly rollovers, calendar transitions, task edits) out of the frozen system prefix (drove 8 mutations in the leading Live Context block; 8 earliest-diverging).
  - Route one-shot notices (learned, atRisk, pressureNotice, backupNote) to the ephemeral turn slot so their appearance and immediate Step+1 removal stop busting prefix caches.
  - Freeze checkpointBlock only after post-compaction manifest polling settles so pending polls never rewrite an active prefix.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
