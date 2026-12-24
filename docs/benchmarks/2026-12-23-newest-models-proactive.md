# Proactive loading on the newest models: gbrain v0.60.884.0 with and without it

**Note, December 24, 2026:** the agent saw 11 read tools picked from gbrain's full list, not the 9 an install with `gbrain setup claude-code` lists. So these results hold for this setup. The numbers are unchanged. [Every setup](../results-archive.md#which-gbrain-tools-the-agent-saw).

- **We learned that pointing an agent to the right page before it searches still saves money on the newest models.** A
  session of three questions cost $0.163 with gbrain's proactive loading and $0.423 without it, 26 cents less (95%
  interval 19 to 33; measured with keyword search only; with embeddings not measured yet). It was cheaper on all three models: Claude Opus 5.6, Gemini 4 Neon and particle-1. **You should**
  leave proactive loading on.
- **We learned that it saves searching, not mistakes.** Agents made 1.7 tool calls per question instead of 10.3. They
  answered 83 of 90 questions exactly, against 77 of 90 without it, which is no difference we could measure (6.7 points,
  95% interval -3.3 to 17.8). **You should** expect a smaller bill, not better answers.
- **This is gbrain's context engine for OpenClaw, and it only runs if you switch it on yourself.** `gbrain setup openclaw`
  doesn't: you choose gbrain under `plugins.slots.contextEngine` and allow two hooks. Claude Code and Codex get gbrain's
  pages through a hook instead, which this test didn't run. A
  [run in Claude Code](2026-12-23-newest-models-proactive-claude-code-preregistration.md) is planned.
- **gbrain searched by keyword only in this test,** with embeddings off, on both sides. With an embedding key it also searches
  by meaning, and an agent without proactive loading may then find a page in fewer steps. So your saving may be smaller.
  We haven't measured it.
- **We learned that the new release loads no worse than the one before it.** `v0.60.881.0` cost $0.161 a session and got
  80 of 90 right. **You should** pick between the two for other reasons.
- **On Opus 5.6, proactive loading costs the model some of its earlier thinking.** gbrain takes its pointers out again on
  the next request, and Opus 5.6 ties its thinking to the exact text before it. We had the API drop such thinking instead
  of refusing, in all arms, as OpenClaw does. It was dropped only with loading on: 60 blocks in 10 sessions. Opus still
  answered all 30 questions exactly and cost 63% less ([more](#dropped-thinking-on-opus-56)).

Settled call: if you run gbrain's context engine in OpenClaw, leave proactive loading on, because it still cuts the cost of a session on every one of the newest models

Registered before any paid call: [preregistration](2026-12-23-newest-models-proactive-preregistration.md).

## Results

10 sessions of three questions per model and arm. "Exact" means every item, no extra ones, and the right count or pairs.

| Model | Exact: new, on | Exact: new, off | Exact: previous, on | Cost per session: new, on | New, off | Previous, on |
|---|---:|---:|---:|---:|---:|---:|
| Claude Opus 5.6 | 30 of 30 | 30 of 30 | 30 of 30 | `$0.187` | `$0.503` | `$0.184` |
| Gemini 4 Neon | 30 of 30 | 30 of 30 | 30 of 30 | `$0.294` | `$0.725` | `$0.288` |
| particle-1 | 23 of 30 | 17 of 30 | 20 of 30 | `$0.008` | `$0.041` | `$0.011` |
| **All** | **83 of 90** | **77 of 90** | **80 of 90** | **`$0.163`** | **`$0.423`** | **`$0.161`** |

"New" is `v0.60.884.0`, "previous" is `v0.60.881.0`, and "on" and "off" are proactive loading.

| Comparison, all three models | Cost per session | Exact answers | Holm-corrected p for cost |
|---|---:|---:|---:|
| **On against off, new release (primary)** | **-26.0 cents (-32.9 to -19.4)** | +6.7 points (-3.3 to +17.8) | 0.0002 |
| New against previous, both on | +0.2 cents (-0.5 to +1.0) | +3.3 points (-7.8 to +15.6) | 0.63 |

Only these two decide. The per-model rows are descriptions.

| Model | Tool calls per question: on | Off | First call opens the right page: on | Off | Cost per correct answer: on | Off |
|---|---:|---:|---:|---:|---:|---:|
| Claude Opus 5.6 | 1.0 | 5.1 | 100% | 50% | `$0.0622` | `$0.1676` |
| Gemini 4 Neon | 2.4 | 10.1 | 100% | 67% | `$0.0981` | `$0.2416` |
| particle-1 | 1.8 | 15.7 | 100% | 27% | `$0.0034` | `$0.0241` |

- **All three tries right:** 100% on Opus 5.6 and Neon in every arm. On particle-1 it's 41% with loading, 16% without and
  27% with the previous release.
- **The cached start of the prompt never changed** within a session, in any arm.
- **Unfinished questions:** none. All 270 ended with an answer.

## particle-1 often used wrong field names

The answer tool has a field called `ids` for the list. particle-1 often made up its own name, such as `ids_placeholder` or
`ids_compat`. The numbers above score what it handed in, whatever the field was called. The list still had to be exactly
right, and a list that was never handed in, or handed in several times under different names, is a miss.

| particle-1, exact answers | New, on | New, off | Previous, on |
|---|---:|---:|---:|
| Scored by content (decides) | 23 of 30 | 17 of 30 | 20 of 30 |
| Scored by the tool's own field names | 14 of 30 | 10 of 30 | 14 of 30 |

- **We fixed this rule after the pilot and before the first counted answer.** The dated amendment in the plan has what we
  knew then. By field names alone, on against off is +4.4 points (-4.4 to +14.4), so the call is the same.
- **We don't know why it happens.** Opus 5.6 and Neon always used the right names with the same tool.
- **If you give particle-1 a tool with several fields,** check the names it sends back and ask again when they're wrong.

## Dropped thinking on Opus 5.6

| Opus 5.6, 10 sessions each | New, on | New, off | Previous, on |
|---|---:|---:|---:|
| Thinking blocks dropped: first question | 0 | 0 | 0 |
| Second question | 20 | 0 | 20 |
| Third question | 40 | 0 | 40 |
| Average cost: first question | `$0.093` | `$0.235` | `$0.090` |
| Second question | `$0.047` | `$0.134` | `$0.046` |
| Third question | `$0.047` | `$0.133` | `$0.048` |
| Exact answers | 30 of 30 | 30 of 30 | 30 of 30 |

The second and third questions cost about a third of what they cost without loading, even after losing that thinking. We
can't say what the loss alone costs, because no arm had loading without it. These sessions are short and every question
stands on its own. In long work where one step builds on the last, losing earlier thinking may matter more.

## One case

The first question asks for every active station of a network and their number. The answer is one page with 30 of them.

- **With loading:** Opus 5.6 opened that page at once and answered, for 9 cents.
- **Without:** it searched, listed two sets of pages, opened the page, looked at one station and searched again for retired
  ones. Same answer, 25 cents.

## Setup

- **What ran:** 90 sessions, 270 questions, on a made-up company brain of 142 pages (seed `20261208`). None is missing, and
  none ended in a provider error. Every response named the model that was asked for.
- **Builds:** gbrain `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`) and `v0.60.881.0`
  (`28a0997f0088a873aaffc1d2b313d2133274f5de`), the Stable release on December 23. "Off" is the same new build and tools,
  without pointers.
- **GPT-6.3 Astra wasn't tested** as a model that answers. The result covers Claude Opus 5.6, Gemini 4 Neon and
  particle-1.
- **Settings that aren't gbrain's defaults:** embeddings were off (`--no-embedding`, `--no-embed`). The agent got 11 read-only
  tools from gbrain's full set (`--surface full`). gbrain's startup hooks and backup check were off. The loading mode,
  `tail_ephemeral`, is the default in both releases.
- **Same time:** all three arms ran between 19:49 and 20:06 UTC on December 23, one machine per build.
- **Scored by code,** with no model judge.
- **Evidence class:** a regression check on a fixed public set that earlier runs used, not held-out confirmation.
- **Not comparable with the older report:** the models are new, so these numbers start a new series. The
  [December 10 study](2026-12-10-inventory-proactive-v060833.md) stays as published.
- **What this can't show:** every question has one page with the whole answer, which is where pointers help most. Accuracy
  differences under about 10 points don't show up with 90 questions per arm.
- **Statistics:** pairs of the same model and repeat, 95% intervals from 10,000 draws over pairs, fixed seed. Costs are list
  prices.

**Two pilots came first, and neither is counted.** The first stopped on Opus 5.6 because of the thinking rule above. The
second passed, and showed particle-1's field names.

## Recount

```bash
bun docs/benchmarks/2026-12-23-newest-models-proactive/analyze.ts
```

It starts from every saved session and answer in [records](2026-12-23-newest-models-proactive/records/) and fails if a number
in [report.json](2026-12-23-newest-models-proactive/report.json) differs.
[run.json](2026-12-23-newest-models-proactive/run.json) has the builds and times, and the manifests in
[records](2026-12-23-newest-models-proactive/records/) have the limits and settings.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
