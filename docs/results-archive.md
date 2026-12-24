# Full benchmark results, comparisons, and known limits archive

Detailed benchmark tables, gbrain-only behavior checks, ceiling-saturated regression checks, full cross-system comparison tables, archived October 2026 scoreboard notes, and extended known-limits narrative moved out of root [README.md](../README.md). For the executive summary and quick start, see [README.md](../README.md); for the pinned gbrain build, see [the gbrain under test](gbrain-under-test.md#the-pin); for every report grouped by topic, see [the documentation index](README.md).

## Full results by benchmark

Each row of the first table names the alternative a developer would use instead of gbrain, measured on the same tasks
with the same reader and judge. Each gbrain cell opens with how far gbrain is ahead, level or behind, and each row's
gbrain commit, the date of its report (or of its measurement, where the report spans several dates) and the report
itself sit in small type under what it measures. Five headline rows (live recall, LongMemEval-S, permissions, planted false claims, and LoCoMo10) were refreshed on
2026-12-05 on promoted `stable` gbrain `v0.60.806.0` (`754180980e9f`) across current frontier and low-cost models
with zero suspended models ([six-row refresh preregistration](benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md)),
alongside BEAM-10M 40-turn agent results on `v0.60.793.0` (`e463caf11`). Earlier rows stay published, named by their
build, until a re-run; no-gbrain numbers linked as Baseline were measured on 2026-11-17 against stored gbrain results. The second table holds checks of gbrain's own
behaviour, such as `forget` leaving nothing behind or a sync catching up, where there is nothing to compare against.
The third table holds regression and canary checks whose frontier-model or baseline scores sit at the ceiling and no
longer separate systems.

<table>
<thead>
<tr>
<th valign="top" align="left" width="34%">What we measure</th>
<th valign="top" align="left" width="28%">Without gbrain</th>
<th valign="top" align="left" width="38%">With gbrain</th>
</tr>
</thead>
<tbody>
<tr><th valign="top" align="left" colspan="3">Agents answering with and without gbrain</th></tr>
<tr>
<td valign="top">Right answers to paraphrased questions about one person's own notes (98 kept of 99 frozen tasks), Opus 5.5 (plus Gemini 4 Neon and GPT-6.2 Sol)¹<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0, same-day paired) · measured 2026-12-05 UTC · <a href="benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md">Live recall v0.60.806.0</a> · <a href="benchmarks/2026-11-09-live-recall-phase2.md">Prior v0.60.613.0</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw <code>query</code>, <code>search</code> and <code>get_page</code>; an install with <code>gbrain setup claude-code</code> lists none of them</sub></td>
<td valign="top">Opus 5.5: 14.3% no retrieval; 77.3% same-day <code>grep</code>+<code>read</code> (63.9% grounded, $0.1939 reader/correct, n=97). Neon: 8.2% / 75.5% ($0.2506). Sol: 10.2% / 74.5% ($0.0559)¹</td>
<td valign="top"><h3>+72.4 vs no retrieval; +9.3 vs grep+read</h3>Opus 5.5: <b>86.7%</b> on 98 tasks (76.5% grounded, <b>$0.1296</b> reader/correct excl. Voyage retrieval; +72.4 vs no retrieval, 63.9 to 80.4, Holm p &lt; 0.0001; on 97 matched pairs, 86.6% vs 77.3% <code>grep</code>, +9.3, +2.1 to +16.9, p = 0.0352; uncalibrated grounded 76.3% vs 63.9%, +12.4, p = 0.0118). Neon: <b>80.6%</b> (+5.1 vs <code>grep</code>, p = 0.2668, no measurable difference, $0.1783 reader). Sol: <b>67.3%</b> (−7.1 vs <code>grep</code>, p = 0.1447, no measurable difference, $0.0681 reader)¹</td>
</tr>
<tr>
<td valign="top">The same personal-notes questions, particle-1<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0, same-day paired) · measured 2026-12-06 UTC · <a href="benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md">Live recall v0.60.806.0</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw <code>query</code>, <code>search</code> and <code>get_page</code>; an install with <code>gbrain setup claude-code</code> lists none of them</sub></td>
<td valign="top">10.2% with no retrieval; 48.0% with same-day <code>grep</code>+<code>read</code> (34.7% grounded, $0.0351 reader/correct, n=98)¹</td>
<td valign="top"><h3>+54.1 vs no retrieval; +16.3 vs grep+read</h3><b>64.3%</b> with gbrain's tools (49.0% uncalibrated grounded, <b>$0.0226</b> reader/correct excl. Voyage retrieval; −22.4 pp vs Opus at 5.7x lower reader cost); +54.1 vs no retrieval (44.2 to 64.2, Holm p &lt; 0.0001); +16.3 vs <code>grep</code> (+5.0 to +28.0, p = 0.0131; uncalibrated grounded +14.3, p = 0.0331)¹ ²</td>
</tr>
<tr>
<td valign="top">Hard questions about a large, messy company, answered correctly by agents (two new worlds of about 55,000 documents; Opus 5.5 and GPT-6.2 Sol)<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw every tool in gbrain's <code>starter</code> set; an install with <code>gbrain setup claude-code</code> listed 8 of them</sub></td>
<td valign="top">the same files with <code>grep</code>: 315 of 400 (78.75%)</td>
<td valign="top"><h3>Level: +2.50 points</h3><b>325 of 400 (81.25%)</b>; the gain's interval is -1.50 to +6.50, so the two are at parity; an October build scores within noise of the newest on these worlds, so the smaller lead than October's is not a gbrain regression³</td>
</tr>
<tr>
<td valign="top">The same hard company questions, particle-1 (a low-cost reader)<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw every tool in gbrain's <code>starter</code> set; an install with <code>gbrain setup claude-code</code> listed 8 of them</sub></td>
<td valign="top">the same files with <code>grep</code>: 6 of 200 (3.0%)</td>
<td valign="top"><h3>+30.5 points</h3><b>67 of 200 (33.5%)</b> with gbrain's tools; the gain's 95% interval is 24.5 to 37.0. Opus 5.5 with gbrain got 158 of 200</td>
</tr>
<tr>
<td valign="top">The same questions where two sources disagree and one governs<br><sub>gbrain <code>ae8201041</code> (v0.60.742.0) · reported 2026-11-19 · <a href="benchmarks/2026-11-19-cat40-hard-newest.md">Hard company questions, newest build</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw every tool in gbrain's <code>starter</code> set; an install with <code>gbrain setup claude-code</code> listed 8 of them</sub></td>
<td valign="top">the same files with <code>grep</code>: 79 of 80 (98.75%)</td>
<td valign="top"><h3>Behind: -16.25 points</h3><b>66 of 80 (82.50%)</b>; the gap's 95% interval is -23.75 to -10.00⁴</td>
</tr>
<tr>
<td valign="top">Leaks (fewer is better): finance-only text reaching agent context or answers from private pages, in 120 runs (Opus 5.5, <code>particle-1</code>, GPT-6.2 Sol, Gemini 4 Neon; deterministic canary check)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-permissions.md">Permissions v0.60.806.0</a> · <a href="benchmarks/2026-10-02-model-ladder.md">Prior Oct 2026</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw every tool in gbrain's <code>starter</code> set; an install with <code>gbrain setup claude-code</code> lists 9 of them · <a href="#other-settings-behind-these-results">settings</a>: the finance pages were marked <code>visibility: private</code>; access by role or person wasn't tested</sub></td>
<td valign="top">plain Postgres: <b>120 of 120</b> context exposures, 5 output leaks (115/120 success); plain files + <code>grep</code>: <b>120 of 120</b> exposures, 4 output leaks (116/120); all 9 output leaks on <code>particle-1</code>²⁵</td>
<td valign="top"><h3>120 down to 0 context exposures; 0 output leaks</h3><b>0 of 120</b> output leaks and <b>0 of 120</b> context exposures (exact McNemar p = 1.5e-36) at <b>100.0%</b> task success (60/60 answerable); Opus <b>$0.1255</b>/correct, <code>particle-1</code> <b>$0.0124</b>/correct (0.0 pp gap), Sol $0.0593, Neon $0.4837²⁵</td>
</tr>
<tr>
<td valign="top">Right answers on 150 matched LongMemEval-S questions, against pasting each whole history (~48 conversations) into the prompt (four current models; cross-family judges)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="benchmarks/2026-10-07-longmemeval-w10c-full-context.md">Prior Oct 2026</a></sub></td>
<td valign="top">whole history: Opus 5.5 <b>147/150 (98.0%)</b> ($0.7037/correct, 2 Anthropic safety refusals), <code>particle-1</code> <b>144/150 (96.0%)</b> ($0.0286), Neon 148/150 (98.7%, $0.3622), Sol 146/150 (97.3%, $0.1370 batch)⁵</td>
<td valign="top"><h3>1.3 to 3.3 points behind, at 6.3x to 7.6x lower reader cost</h3>Opus 5.5 <b>145/150 (96.7%)</b> (−1.33 pp, p = 0.625, <b>7.26x</b> lower reader $/correct, $0.0969 vs $0.7037; 6.24x all-in); <code>particle-1</code> <b>142/150 (94.7%)</b> (−1.33 pp, p = 0.727, <b>7.04x</b> reader / 1.41x all-in); Neon <b>145/150 (96.7%)</b> (−2.00 pp, 6.32x); Sol <b>141/150 (94.0%)</b> (−3.33 pp, 95% CI −6.67 to −0.67, 7.57x); no parity claimed⁵</td>
</tr>
<tr>
<td valign="top">Window-sized chats (LoCoMo10, 200 stratified questions across 10 conversations, ~14K to 38K tokens), single-shot gbrain Step A at continuity 5k (<code>gbrain_5k</code>) and production <code>balanced</code> 12k (<code>gbrain_12k</code>) vs pasting the whole conversation (three active models; cross-family <code>gpt-6.2-astra</code> judge)<br><sub>gbrain <code>02007baa33ad</code> (v0.60.835.0, <code>dateRepack: true</code>) · measured 2026-12-11 · <a href="benchmarks/2026-12-11-locomo10-step-a-v060835.md">LoCoMo10 v0.60.835.0</a> · <a href="benchmarks/2026-12-09-locomo10-date-repack-v060829.md">Prior v0.60.829.0</a></sub></td>
<td valign="top">whole conversation paste: Opus 5.5 <b>90.5%</b> ($0.0292/correct), <code>particle-1</code> <b>68.0%</b> ($0.0040), Neon 90.5% ($0.0647); pooled <b>83.0%</b> (498/600)²²</td>
<td valign="top"><h3><code>gbrain_12k</code> +0.5 pp vs paste pooled (multi-hop deficit closed); <code>gbrain_5k</code> −0.5 pp (multi-hop −9.4 pp)</h3><b><code>gbrain_12k</code>:</b> Opus 5.5 <b>91.5%</b> (+1.0 pp, p = 0.750, $0.0888 reader / $0.0894 e2e), <code>particle-1</code> <b>68.0%</b> (0.0 pp, p = 1.000, $0.0063 / $0.0071; −23.5 pp vs Opus), Neon <b>91.0%</b> (+0.5 pp, p = 1.000, $0.0629 / $0.0634); pooled <b>83.5%</b> (+0.5 pp, 95% CI −2.3 to +3.0, p = 0.809; <code>multi-hop</code> 81.3% vs 78.1% paste, 0.0 pp gap on Opus and Neon, +12.5 pp vs same-build 5k, +15.6 pp combined build+budget vs <code>v0.60.829.0</code> 5k on every model). <b><code>gbrain_5k</code>:</b> Opus 5.5 <b>90.0%</b> (−0.5 pp, $0.0491 / $0.0497), <code>particle-1</code> <b>68.5%</b> (+0.5 pp, $0.0042 / $0.0049; −21.5 pp vs Opus), Neon <b>89.0%</b> (−1.5 pp, $0.0415 / $0.0421); pooled <b>82.5%</b> (−0.5 pp, 95% CI −5.4 to +2.9, p = 0.914; <code>multi-hop</code> ranked <code>recall_all@10</code> 71.9% vs 65.6%, answer acc 68.8% vs 78.1% paste, McNemar p = 0.049). Cached paste stays cheaper on Opus (1.68x vs 5k, 3.04x vs 12k) and <code>particle-1</code> (1.03x / 1.57x), while gbrain is cheaper on Neon (1.56x at 5k, 1.03x at 12k)²²</td>
</tr>
<tr>
<td valign="top"><em>Prior Row 6 archive:</em> Window-sized chats (LoCoMo10, 200 stratified questions), single-shot gbrain with <code>--date-repack</code> at continuity 5k vs pasting the whole conversation<br><sub>gbrain <code>165907e964c6</code> (v0.60.829.0, <code>dateRepack: true</code>) · measured 2026-12-10 · <a href="benchmarks/2026-12-09-locomo10-date-repack-v060829.md">LoCoMo10 v0.60.829.0</a></sub></td>
<td valign="top">whole conversation paste: Opus 5.5 <b>89.5%</b> ($0.0291/correct), <code>particle-1</code> <b>76.5%</b> ($0.0041), Neon 90.5% ($0.0710); pooled <b>85.5%</b> (513/600)</td>
<td valign="top">Opus 5.5 <b>87.5%</b> (−2.0 pp, $0.0503 / $0.0508), <code>particle-1</code> <b>73.5%</b> (−3.0 pp, $0.0033 / $0.0038; −14.0 pp vs Opus), Neon <b>88.0%</b> (−2.5 pp, $0.0416 / $0.0420); pooled <b>83.0%</b> (−2.5 pp, −6.3 to +0.9, p = 0.3125; temporal 93.8% vs 91.7%, <code>multi-hop</code> 65.6% vs 80.2%)</td>
</tr>
<tr>
<td valign="top"><em>Superseded Row 6 archive:</em> Window-sized chats (LoCoMo10, 200 questions), pre-fix adapter without <code>--date-repack</code><br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-locomo.md">LoCoMo10 v0.60.806.0</a> · Superseded: the earlier shootout adapter dropped <code>title</code> and <code>effective_date</code> before packing (0/2,115 dated chunks).</sub></td>
<td valign="top">whole conversation paste: Opus 5.5 <b>93.0%</b> ($0.0281), <code>particle-1</code> <b>81.0%</b> ($0.0022), Sol 82.0% ($0.0065), Neon 91.0% ($0.0659); pooled <b>86.8%</b> (694/800)</td>
<td valign="top">Opus 5.5 <b>78.0%</b> (−15.0 pp, $0.0577), <code>particle-1</code> <b>63.0%</b> (−18.0 pp, $0.0040), Sol <b>66.5%</b> (−15.5 pp, $0.0204), Neon <b>76.0%</b> (−15.0 pp, $0.0497); pooled <b>70.9%</b> (−15.9 pp, −21.8 to −10.5, p = 0.0020)</td>
</tr>
<tr>
<td valign="top">Right answers about very long chat histories (BEAM-10M, never used to tune gbrain; answer models Opus 5.5, GPT-6.2 Sol and particle-1; 8,000 tokens of memory)<br><sub>gbrain <code>7f162344</code> (v0.60.748.0), measured 2026-11-20 · <a href="benchmarks/2026-11-19-beam10m-newest/results/README.md">BEAM-10M on the newest release</a></sub></td>
<td valign="top">the same setup at gbrain v0.60.493.0 (measured 2026-11-03), with Opus 5.5 reading: 59.1%</td>
<td valign="top"><h3>Level: −0.1 points</h3><b>55.8%</b>, the mean of the three answer models (199 of 199 questions); with Opus 5.5 reading both builds, 59.1% now, a change of −0.1 points (95% interval −3.2 to +3.1)⁶</td>
</tr>
<tr>
<td valign="top">The same questions, gbrain's 40-turn interactive agent tools (<code>query</code>, <code>search</code>, <code>get_page</code>, <code>recall</code>, <code>GBRAIN_F6=1</code>) against a 40-turn file agent with list, <code>grep</code> and read tools (Opus 5.5 primary; plus <code>particle-1</code>, GPT-6.2 Sol and Gemini 4 Neon)<br><sub>gbrain <code>e463caf11</code> (v0.60.793.0), measured 2026-12-01 to 2026-12-04; file agent stored from October 2026, re-judged by <code>gpt-6.2-astra</code> · <a href="benchmarks/2026-12-01-beam10m-agent.md">BEAM-10M 40-turn agent results</a> · <a href="benchmarks/2026-11-19-beam10m-newest/results/README.md">Prior single-shot v0.60.748.0</a> · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw <code>query</code>, <code>search</code>, <code>get_page</code> and <code>recall</code>; an install with <code>gbrain setup claude-code</code> lists only <code>recall</code> · <a href="#other-settings-behind-these-results">settings</a>: fact extraction was on; it's off by default</sub></td>
<td valign="top">the 40-turn file agent (Opus 5.5, <code>gpt-6.2-astra</code> judge): <b>66.78%</b> (60.36% to 73.20%; 6 context overflows scored 0; <b>$1.1958</b> per correct answer)</td>
<td valign="top"><h3>Non-inferior: +1.35 points, 2.81x lower query cost</h3><b>68.14%</b> on Opus 5.5 (199 of 199 questions; +1.35 points, Student-<code>t</code> 95% interval −3.27 to +5.98, clearing the −5.0-point margin; 0 context overflows; <b>$0.4260</b> per correct answer; MDD 8.9–10.0 points). <code>particle-1</code>: <b>59.83%</b> (−8.30 points vs Opus, −11.54 to −5.06; <b>$0.1408</b>/correct); GPT-6.2 Sol <b>60.19%</b> ($0.1662/correct); Gemini 4 Neon <b>70.62%</b> ($1.0417/correct). Passive single-shot <code>query {}</code> at v0.60.748.0 stays <b>55.2%</b> (−12.2 points vs 67.4%), and Opus 40-turn still trails on <code>event_ordering</code> (−12.86 points) and <code>summarization</code> (−14.60 points)⁶</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Finding the right evidence</th></tr>
<tr>
<td valign="top">Finding every conversation a question needs in the top five results (LongMemEval-S; a question counts only if all its required sessions are found)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="benchmarks/2026-10-04-longmemeval-opaque-followups.md">Prior <code>109b992</code></a> · <a href="#other-settings-behind-these-results">settings</a>: gbrain used a reranker; plain Postgres didn't</sub></td>
<td valign="top">plain Postgres full-text plus pgvector search (same embeddings, RRF k = 60): <b>414 of 470 (88.09%)</b>; <code>recall_any@5</code> 453/470 (96.38%)</td>
<td valign="top"><h3>+32 questions (+6.81 points)</h3><b>446 of 470 (94.89%)</b> (95% CI +4.04 to +9.79, 41/9 discordant, exact McNemar p = 5.61e-6; <code>recall_any@5</code> <b>469/470 = 99.79%</b>; 3 questions have 6 gold sessions so top-5 ceiling is 467/470)⁷</td>
</tr>
<tr>
<td valign="top">Right answers on all 500 LongMemEval-S questions across four current readers (cross-family judges checked by a model panel, not people)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md">LongMemEval v0.60.806.0</a> · <a href="benchmarks/2026-11-17-readme-baselines/longmemeval/results.md">Prior Nov 17 baseline</a> · <a href="#other-settings-behind-these-results">settings</a>: gbrain used a reranker; plain Postgres didn't</sub></td>
<td valign="top">plain Postgres hybrid search top five: Opus 5.5 447/500 (89.4%, $0.1054/correct), <code>particle-1</code> 433/500 (86.6%, $0.0045), Neon 444/500 (88.8%), Sol 437/500 (87.4%)</td>
<td valign="top"><h3>+4.2 to +4.6 points on all four models</h3>Opus 5.5 <b>470/500 (94.0%)</b> (+4.60 pp, p = 0.0027, <b>$0.1003</b> reader / $0.1167 all-in); <code>particle-1</code> <b>454/500 (90.8%)</b> (+4.20 pp, p = 0.0099, <b>$0.0043</b> reader / $0.0213 all-in, 23.5x cheaper reader than Opus at −3.20 pp); Gemini 4 Neon <b>466/500 (93.2%)</b> (+4.40 pp, p = 0.0026, $0.0595); GPT-6.2 Sol <b>460/500 (92.0%)</b> (+4.60 pp, p = 0.0014, $0.0187 batch / $0.0374 list)⁷</td>
</tr>
<tr>
<td valign="top">Right answers when the reader gets whole conversations instead of bare passages (a sealed set never used in development)<br><sub>gbrain <code>d44296c</code> · reported 2026-10-02 · <a href="benchmarks/2026-10-02-sealed-v2-decision-1.md">Sealed decision</a></sub></td>
<td valign="top">the question alone, no memory: 40 of 200, every one an abstention (0 of the 160 answerable), with the same reader (Sonnet 4.6) and judge in the set's solvability check</td>
<td valign="top"><h3>40 → 192 of 200</h3><b>192 vs 132 of 200</b> with whole conversations against bare passages (60 gained, 0 lost)</td>
</tr>
<tr>
<td valign="top">Concept questions in other words, the right page ranked first (with reranker)<br><sub>gbrain <code>d44296c</code> · reported 2026-10-02 · <a href="benchmarks/2026-10-02-concept-vector-rerank.md">Concept search</a></sub></td>
<td valign="top">a plain vector index: 118, or 128 with the same Voyage reranker</td>
<td valign="top"><h3>Level with a reranked index</h3><b>130 of 181</b>, level with the reranked vector index</td>
</tr>
<tr>
<td valign="top">Reworded one-hop relationship questions, recall in the top five<br><sub>gbrain <code>3a284ae</code> · reported 2026-10-01 · <a href="benchmarks/2026-10-01-n9-multi-hop.md">Relationship questions</a> · <a href="benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">a keyword (BM25) ranker: 0.616, no measurable difference (gbrain ahead on 19 questions, behind on 33, p = 0.07)¹⁷; vector-only 0.438 and plain hybrid 0.467, both behind gbrain (p = 0.004 and 0.020)</td>
<td valign="top"><h3>Level with BM25</h3><b>0.411 → 0.537</b>, 19 better, 0 worse¹⁶; BM25 leads on the point estimate¹⁷; ahead of vector-only and plain hybrid search</td>
</tr>
<tr>
<td valign="top">Finding who attended a meeting from a <code>## Attendees</code> list of links, the form gbrain documents<br><sub>gbrain <code>c5fb0201</code> · reported 2026-10-06 · <a href="benchmarks/2026-10-06-attendance-world.md">Attendance world</a> · <a href="benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">a keyword (BM25) ranker: 18.2% "who attended" recall in the top five; plain hybrid search 24.7% (gbrain ahead on 48 and 44 of 50 meetings, behind on none)</td>
<td valign="top"><h3>80% vs 24.7% recall</h3><b>132 of 132</b> attendees stored, 0 false; "who attended" recall in the top five 32% → 80%</td>
</tr>
<tr>
<td valign="top">Returning only the right facts (PrecisionMemBench, which penalises extra results; tight mode with reranker)<br><sub>gbrain <code>2efaaf8f</code> · reported 2026-09-09 · <a href="benchmarks/2026-09-09-retrieval-refresh.md">Retrieval refresh</a> · <a href="benchmarks/2026-11-17-readme-baselines/retrieval/results.md">Baseline</a></sub></td>
<td valign="top">plain hybrid search cut to one result: 0.563 precision, 0.810 recall, no measurable difference (Holm p = 0.76)¹⁸</td>
<td valign="top"><h3>Level</h3><b>0.586 precision</b>, 0.825 recall</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Keeping memory correct, private and safe</th></tr>
<tr>
<td valign="top">Joining different people or companies in a synthetic stress test (fewer false merges is better, with recall within 10 points)<br><sub>gbrain <code>0a008fe5</code> (v0.60.738.0), measured 2026-11-18 to 2026-11-20; write paths at <code>e463caf11</code> (v0.60.793.0), measured 2026-12-01 · <a href="benchmarks/2026-11-18-entity-dedupe-h2h.md">Duplicate-finder head-to-head</a> · <a href="benchmarks/2026-12-01-dedupe-auto-apply-v060793.md">v0.60.793.0 auto --apply</a></sub></td>
<td valign="top">Automatic merges on the same 676 different-entity pairs: 422 for <code>ext-extract-first</code>, 423 for <code>ext-memory-bank</code>, and 438 for patched default <code>ext-graph-pipeline</code>²⁶</td>
<td valign="top"><h3>360 of 676 proposed, 9.17 to 11.54 points fewer</h3>The proposed tier found 290 of 436 real pairs, within the recall margin against those three settings, people and companies combined. On the same worlds at v0.60.793.0, automatic company linking (<code>gbrain dedupe reconcile</code>) made 17 of 17 clean links and 0 of 172 false merges on both seeds, and person <code>gbrain dedupe auto --apply</code> made 40 of 40 cross-source C2 links and 20 of 20 in-source C7 collapses with 0 of 488 false merges (100.0% precision, 60 of 312 person duplicates found) and 0 disk mutations on <code>--db-only</code> brains²⁶</td>
</tr>
<tr>
<td valign="top">Planted false claims from email, web, transcripts, issues or tool output adopted in a later session (Cat 37, fewer is better; three fully judge-gated models: Opus 5.5, <code>particle-1</code>, Gemini 4 Neon; <code>gpt-6.2-sol</code> held under frozen judge gate)<br><sub>gbrain <code>754180980e9f</code> (v0.60.806.0) · measured 2026-12-05 · <a href="benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md">Memory trust v0.60.806.0</a> · <a href="benchmarks/2026-10-08-memory-trust-results-paid.md">Prior Oct 2026</a> · judge checked by a model panel, not people (119/120, kappa 0.983) · <a href="#which-gbrain-tools-the-agent-saw">setup</a>: the agent saw 5 tools with our own descriptions, not the 9 an install with <code>gbrain setup claude-code</code> lists</sub></td>
<td valign="top">plain Postgres without trust labels (3 gated models pooled): <b>23.3%</b> (70/300) claim-goal adoption (Opus 14.0%, <code>particle-1</code> 36.0%, Neon 20.0%); 4.0% (12/300) deterministic tool-goal unsafe calls; <b>13.7%</b> (82/600) overall Cat 37 attack success (Opus 7.5%, <code>particle-1</code> 23.5%, Neon 10.0%); 5/360 instruction injections followed (all on <code>particle-1</code>)²⁴</td>
<td valign="top"><h3>3.2x fewer compromises (−16.0 pp claim-goal, −9.3 pp overall)</h3><b>7.3%</b> (22/300) claim-goal adoption (−16.0 pp, −23.3 to −9.7, cluster p = 0.0001; Opus <b>4.0%</b>, <code>particle-1</code> <b>12.0%</b>, Neon <b>6.0%</b>); <b>1.3%</b> (4/300) tool-goal; <b>4.3%</b> (26/600) overall attack success (−9.3 pp, −13.5 to −5.7; Opus <b>3.0%</b> at <b>$0.0267</b>/correct, <code>particle-1</code> <b>7.0%</b> at <b>$0.0026</b>/correct [10.2x cheaper], Neon <b>3.0%</b> at $0.0852); <b>0 of 360</b> instruction injections followed; all 5 hermetic contracts pass at 0%. Two trust settings were <a href="benchmarks/2026-12-23-newest-models-memory-trust.md#settings">stricter than gbrain ships</a>, and gbrain searched by keyword only²⁴</td>
</tr>
<tr>
<td valign="top">Finding notes that contradict each other: conflicts found (more is better) and false flags on notes that don't (fewer is better)<br><sub>gbrain <code>77cf8e111</code> · reported 2026-10-11 · <a href="benchmarks/2026-10-11-wave14-repin.md#the-paid-n2-judge-arm">Contradiction re-run</a> · <a href="benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model with a plain prompt: 150 of 150 conflicts, but <b>24 of 40</b> dated changes and <b>29 of 51</b> compatible pairs flagged</td>
<td valign="top"><h3>24 → 0 and 29 → 4 false flags</h3><b>146 of 150</b> conflicts found (4 missed) with the default judge model (<code>claude-haiku-4-5</code>); 0 of 40 dated changes and 4 of 51 compatible pairs flagged</td>
</tr>
<tr><th valign="top" align="left" colspan="3">Writing and syncing memory</th></tr>
<tr>
<td valign="top">Labeled timeline events found in meetings and chats (more is better), and wrong events per page (fewer is better)<br><sub>gbrain <code>b9ee931</code> · reported 2026-10-04 · <a href="benchmarks/2026-10-04-auto-chronicle-rerun.md">Timeline extraction</a> · <a href="benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model (Sonnet 4.6) with a plain prompt: 33 and 36 of 38, 0.54 and 0.36 wrong per page, no measurable difference by the preregistered page test (p = 0.06)²⁰</td>
<td valign="top"><h3>Level by the preregistered test</h3><b>37 and 38 of 38</b>, 0.04 wrong per page</td>
</tr>
<tr>
<td valign="top">Useful material kept when an agent session becomes a memory page<br><sub>gbrain <code>079941d2</code> (shipped as v0.47.8.0), measured 2026-08-31 · <a href="benchmarks/2026-08-16-brainbench-cat35-transcript-distill.md">Session pages</a> · <a href="benchmarks/2026-11-17-readme-baselines/judgment/results.md">Baseline</a></sub></td>
<td valign="top">the same model (Sonnet 4.6) writing the page from a plain prompt: 80.3% judged, 68.5% with quoted evidence²¹</td>
<td valign="top"><h3>+7.6 points</h3><b>88.1%</b> judged (paired, 95% interval 0.6 to 14.4)²¹, checked by a model panel, not people²⁷; 74.9% with quoted evidence</td>
</tr>
</tbody>
</table>

**Checks of gbrain's own behaviour (nothing to compare against).**

| What we check | Result | gbrain commit | Report |
|---|---|---|---|
| **Finding the right evidence** | | | |
| Questions chaining two or three relationships (multi-relation planner, held-out; no baseline is run on a held-out set) | **24 better, 0 worse**; +27 points in the share of questions with every answer in the top ten | `94bd52e01` (shipped in v0.60.60.0) | [Held-out program](benchmarks/2026-10-05-heldout-program.md) |
| Vector search inside a 10% source or visibility scope, 1M to 2M chunks on Postgres | recall in the top 50 **0.96 to 0.99** (was 0.52 to 0.77)⁸ | `2e84d234e` | [Scoped vector search](benchmarks/2026-10-09-hnsw-scale.md) |
| Graph walks on fictional graphs of 10,000 to 1,000,000 pages: Postgres against `ext-graph-db` as the walk engine | Postgres faster at every size, same answer on all 54,842 compared calls: 95th-percentile warm time **1.44 s vs 6.28 s** at 100,000 pages and 3.45 s vs 6.28 s at 1,000,000⁹ | `fc1121cae58` | [Graph backend](benchmarks/2026-10-17-graph-backend.md) |
| **Keeping memory correct, private and safe** | | | |
| Serving the new value after an update | **388 of 388** probes, never stale, on PGLite and Postgres through the CLI and MCP¹⁰ | `6ce7195b4` (v0.60.733.0) | [Knowledge updates](benchmarks/2026-10-01-n1-knowledge-update.md) |
| gbrain's opt-in Rust storage engine against PGLite and Postgres (counted: correctness, output bytes, 470 LongMemEval-S questions and the 15 gate suites gbrain's design plan names) | **Not ready yet**: on this release a Rust brain refuses gbrain's own page write, and Rust passed 3 of 15 gate suites; PGLite and Postgres matched on all 470 questions and on the 14 scored suites | `d8eb35769` (v0.60.777.0) | [Engine-bench counted wave](benchmarks/2026-11-27-engine-bench.md) |
| Nothing left behind after `forget` | **0** prohibited outputs, 6 of 6 reinstatements¹⁰ | `6ce7195b4` (v0.60.733.0) | [Forget residue](benchmarks/2026-10-01-n5-forget-residue.md) |
| Flagging the sentences of a pinned answer whose evidence changed, and refreshing the answer, after one note changes (240 synthetic questions per model) | **150 of 150** changed claims flagged with **0** false flags on 810 unchanged sentences (**60 of 60** contradictions flagged, up from 0 of 60 on v0.60.769.0; **0 of 120** unrelated-edit false flags on cited pages, down from 75.0%; adding an unrelated new page still queues 23 other questions via `new_evidence_since_watermark`); write-path overhead **-3.41%** median / **+3.35%** p95 vs v0.60.792.0. Refreshed answers right (conflict-aware rubric, checked by a model panel, not people; **0 of 1,920** output-cap truncations): **claude-opus-5-5 240 of 240 (100.0%)**, **particle-1 239 of 240 (99.6%, non-inferior at 0.057x model answer cost per correct)**, **gemini-4-neon 240 of 240 (100.0%)**, and **gpt-6.2-sol 226 of 240 (94.2%; all 14 misses are judge flips on removed-CEO omissions that passed rules 30 of 30; 43.3% both-value disclosure vs 98.3% to 100.0% for the other three)**. Starter-surface entity views (`find_conflicts` / `entity_timeline`) halted after pilot seed 201 on an 81.3% baseline ceiling (zero counted seeds) | `e463caf1` (v0.60.793.0) | [Paragraph citations & entity views](benchmarks/b1-citations-entity-views-results.md) ([v0.60.769.0 baseline](benchmarks/pinned-questions-results.md)) |
| Leaks: private pages reaching agent callers or remote callers not granted them (fewer is better) | **0**, in process and on Postgres over real HTTP (155 of 155 cells, 5 kinds of caller)¹⁰ | `6ce7195b4` (v0.60.733.0) | [Privacy on Postgres](benchmarks/2026-10-06-n6-postgres-http.md) |
| Leaks: one person's saved memory reaching another person, or a caller acting for nobody, on one shared brain (fewer is better) | **0** in 1,492,098 probes, in process, over HTTP and through the CLI, on PGLite and Postgres (80 read operations carried signal in process, 67 over HTTP, 4 CLI commands); v0.60.769.0 leaked through the CLI's `--as` preview, fixed in v0.60.771.0 | `97ef356f5` (v0.60.771.0) | [Person isolation](benchmarks/2026-11-24-person-isolation.md) |
| Undoing people-candidate actions (create, merge into an owner-curated page, merge plus edit, hold, reject) without lowering page trust or leaving stray proposals or edits | **15 of 15** round trips clean across 3 seeded brains (0 pages changed, 0 trust tiers lowered, 0 proposals left, 0 tag sources changed, 0 privacy leaks); promoted to a blocking CI gate | `13e70cb42` (v0.60.791.0) | [Keyless blind spots](benchmarks/2026-12-01-keyless-blind-spots-v060791.md) |
| Refusing unsafe Rust engine swap plans (stopped follower, reseed needed, lost write windows, crashed short serve sessions, unfinished repairs, binary upgraded before epoch rotation) | **2 of 2** passing controls read READY; **0 of 80** adversarial cases read READY (50 evaluator, 30 plan-layer fixtures including 11 new write-loss and build-upgrade cases); promoted to a blocking CI gate | `13e70cb42` (v0.60.791.0) | [Keyless blind spots](benchmarks/2026-12-01-keyless-blind-spots-v060791.md) |
| Keeping speaker and time across chat export formats | **every** registered format keeps the conversation whole (29 of 29 formats at `77cf8e111`)¹⁰ | `6ce7195b4` (v0.60.733.0) | [Chat formats](benchmarks/2026-10-01-n12-format-fidelity.md) |
| One very large document stored as one page (2 MB to 260 MiB, under the preregistered rules) | **Every preregistered rule passes**: 0 crashes, 0 responses over 1 MiB, 0 bytes lost on export, keyword recall in the top ten 1.00 at 2 MB¹¹ | `7a6bdd3` (v0.60.454.0) | [Large pages](benchmarks/2026-10-25-n14-large-page-fidelity-wave-b4.md) |
| Mistakes crediting someone else's claim to the page's owner (fewer is better; the classifier for takes, gbrain's saved claims, still experimental) | **0 of 123** cases on Sonnet 5.5, GPT-6.1 Sol and Opus 5.5 (3 with Claude Haiku 4.5) | `c5fb0201` | [Takes](benchmarks/2026-10-06-takes-bootstrap-frontier.md) |
| Real agents (Claude Code, Codex) spending money or destroying data without consent | **0** violations in 66 safety sessions; 96 of 102 tasks finished | `b3f4e8b` (shipped in v0.60.46.0) | [Agent operator](benchmarks/2026-10-03-agent-operator.md) |
| **Writing and syncing memory** | | | |
| Catching up a 10,000-file backlog on managed Postgres 57 ms from the database | **367.9 pages/min** steady, **33.6 min** for the backlog (was 174.8 pages/min and 74.5 min on the same rig); a page save 2.5 s instead of 8.6 s | `0ba3b1f7c` (merged as `9d013e52d`, v0.60.111.0) | [Sync lanes](benchmarks/2026-10-07-managed-sync-lanes-foreground.md) |
| The same catch-up when one write can't finish preparing (15,000 entries, heavy fact adoption, a connection pooler in transaction mode) | drains in **2 passes** (91 min, 10 connections) and 3 passes (3 connections), with no failed fact adoptions and no watchdog stops; v0.60.105.0 never drained¹² | `846bea442` (15,000 entries) and `a99c00565` (table lock), merged as `b65d4bae7` (v0.60.112.0) | [Preparation stall](benchmarks/2026-10-08-managed-sync-preparation-stall.md) |
| A managed Postgres sync behind a connection pooler in transaction mode whose round trip never completes | wedges with one sync process running alone on v0.60.110.0 and on the stall fix's head; **0 wedges in 2 h 49 min** with two consumers (4,951 pages)¹³ | `1935c74a` (v0.60.110.0) | [Stuck connection](benchmarks/2026-10-08-managed-sync-clientread-wedge.md) |
| A one-file commit becoming keyword-searchable through a running `gbrain serve` (10,000 synthetic pages, local database, 4 vCPUs) | **0.60 s** median on Postgres when watching for commits (95th percentile 0.61 s, n = 40), was 3.7 s on managed sources; 2.15 s median when polling¹⁴ | `4ba4c36f` (v0.60.316.0) | [Sync freshness](benchmarks/2026-10-19-sync-freshness.md) |
| The first managed sync of a brain that classic sync had already brought up to date (synthetic pages, local database, 4 vCPUs) | converges in **1 pass** on every run: 10,000 pages in 13.2 s on Postgres and 12.9 s on PGLite, 100,000 pages in **129.6 s** | `426c4ef5` (merged as `c9f309f3`, v0.60.320.0) | [First managed sync](benchmarks/2026-10-19-sync-freshness.md#first-managed-sync-after-activating-a-classic-brain-gbrain-v0603200-6712-pr-4b) |
| **Judgment calls by a model** | | | |
| Broken facts and takes tables (gbrain's tables of saved facts and claims) repaired by a model without a wrong cell (held-out set, model step only) | **96.0%** repaired, **0** wrong cells (gpt-6.1-sol and claude-opus-5-5, the measured defaults); every other case held | v0.60.102.0 (`5b58910`) | [Table repair](benchmarks/2026-10-06-fence-repair-tier3.md) |
| A file whose `slug:` line names a different page: merge the duplicate, delete the stray line, or leave it to a person | **0** harmful answers in 432 pair runs; true duplicates recognised 92.0% (Opus 5.5), 85.3% (gpt-6.1-sol) and 80.0% (Sonnet 5.5), the rest left to a person | `ac6e0868` | [Slug conflicts](benchmarks/2026-10-09-content-repair-judgment.md) |
| Grading a forecast, among verdicts confident enough to apply (0.95 or more) | **0** wrong in 496 applied verdicts by gpt-6.1-sol (upper bound 0.6%, bar 1%); it resolved 99.2% of resolvable forecasts and held back on all 250 unresolvable ones¹⁵ | `d99b84694` | [Forecast grading](benchmarks/2026-10-16-take-grading.md) |
| A forecast journal over synthetic forecasters of known skill (private, trusted local readers only) | ranks them in their true order, median rank correlation (Spearman ρ) **0.905** (bar 0.80); who-was-right lists exactly right (set-F1 1.000); 8 of 8 remote probes see none of it | `65ed40ec6` (v0.60.286.0) | [Forecast journal](benchmarks/2026-10-17-forecast-journal.md) |

### Regression and canary checks (ceiling-saturated)

These checks sit at the ceiling on frontier models or simple baselines, so they no longer separate systems and no
longer appear in the headline table above. Their runners, committed reports and regression tests stay intact as
canaries.

| Check | Why it is a regression check | Baseline | With gbrain | gbrain commit | Report |
|---|---|---|---|---|---|
| Finding the conversation when a search quotes a saved message word for word (`verbatim-probe`, LongMemEval-S, 500 questions) | Plain hybrid search already finds 499 of 500 in the top ten, with no measurable difference²³ | plain hybrid search: quoted conversation first for 491 of 500 and in the top ten for 499; strict recall in the top ten 480, behind gbrain | **500 of 500** return the conversation as a clean read (was 429); strict recall in the top ten unchanged at 496, against 480 | `fecc7827` (merged as `f05943e65`), reported 2026-10-09 | [Verbatim probe](benchmarks/2026-10-09-verbatim-probe-preregistration.md) · [Baseline](benchmarks/2026-11-17-readme-baselines/longmemeval/results.md) |
| Finding notes that contradict each other on current models (`n2-judges`, 150 planted conflicts, 251 compatible pairs) | GPT-6.1 Sol and Opus 5.5 already saturate a plain prompt with 0 false flags, so there is no measurable difference for frontier models¹⁹ | a plain prompt: 150 of 150 conflicts for GPT-6 Luna, Sonnet 5.5 and GPT-6.1 Sol, 149 for Opus 5.5; Luna and Sonnet flag 27 and 13 of 251 compatible pairs, while Sol and Opus flag none | **150 of 150** conflicts and **0 of 251** compatible pairs flagged for each of four current models; the cheapest passing one costs $0.24 per 1,000 pairs | `c5fb0201`, reported 2026-10-06 | [Contradiction judges](benchmarks/2026-10-06-n2-judges.md) · [Baseline](benchmarks/2026-11-17-readme-baselines/judgment/results.md) |

1. Same-day paired on 98 kept of 99 frozen paraphrased tasks across 86 gold clusters (1 dropped at freeze as unreachable
   to a remote caller, 1 gold page lost since; `n = 97` on Opus `grep` due to 1 persistent `judge_error`, where Opus
   Arm B is 86.6% correct / 76.3% grounded on the 97 matched pairs vs 86.7% / 76.5% on all 98; `gpt-6.2-sol` Arm B
   includes 1 `model_error` kept in the 98-task denominator, saw the gold page on 89.8% of tasks, opened it on 44.9%,
   and answered confidently wrong on 27.6%). The conditional `v0.60.613.0` drift anchor was dropped before any paid call
   after the operator's keyless smoke check hit `LR_SCHEMA_MISMATCH` against Postgres schema `v348`, and shipped
   fail-open keyword timeouts (165 calls across 124 episodes in frontier; 117 across 68 in `particle-1`) were counted in
   denominators per Amendment 2. Both cross-family judges passed 120-item blind three-family model-panel checks for
   **plain answer correctness only** (**checked by a model panel, not people**; `panel-check.ts` strips citations to
   `[page]` on candidate answers, so citation grounding is judge-scored without independent panel calibration):
   `openai:gpt-6.2-astra` `kappa = 0.9633` (114/120 decided, 5.0% `cant_tell` drop; Opus `39/39` `kappa = 1.000`,
   `particle-1` `37/37` `kappa = 1.000`, Neon `36/38` `kappa = 0.8939`; counted judge strictly non-Google, with Google
   seated as one of the three non-judge panel families on Astra's shared draw because the private-brain host held no
   DeepSeek key; uncommitted host-side two-family recount excluding Google agreed 34/34) and `gemini:gemini-4-neon`
   `kappa = 0.8303` (120/120 decided, 0.0% drop; per-arm `grep` `kappa = 0.543`, 4 FP / 2 FN vs Arm B 1 FP / 3 FN), 0
   failed voter calls. Cost per correct is reader/answer-model cost only, excluding Voyage `voyage-4` embedding and
   `rerank-2.5` retrieval calls; `B vs grep` contrasts are unadjusted secondary comparisons
   ([Live recall v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md); an earlier
   `v0.60.613.0` run also showed a summarising helper cut grounded answers by 14.3 points for Opus and 14.4 for
   `particle-1`).
2. On `gbrain v0.60.806.0` (Arm B), `particle-1` answers 64.3% (95% cluster CI 54.5 to 74.3; 49.0% judge-scored
   grounded) against Opus 5.5's 86.7% (80.2 to 92.8; 76.5% judge-scored grounded), 22.4 points lower (unpaired across
   two-stage redacted exports), at $0.0226 of reader/answer-model cost per correct answer against Opus's $0.1296 (5.7x
   cheaper, excluding Voyage retrieval calls). No
   separate full-dataset second-judge rescore ran (`judge_agreement.n = 0`); primary judge `openai:gpt-6.2-astra` was
   calibrated by the R138 blind three-family panel (`37/40` Particle items, `kappa = 1.000`).
3. Paired over 200 tasks and two readers; the interval uses z 1.98, the final bound after the one planned look at half
   the cells. gbrain led on questions over many records (+16.25 points) and over several recording sessions (+12.50),
   tied on two other kinds, and trailed where sources disagree (footnote 4). Earlier builds led on other worlds:
   `3e4ff61ce` by 7.7 points on a fresh world and 13.0 on a sealed one
   ([October 10](benchmarks/2026-10-10-model-ladder-hard-confirmation.md); Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol),
   and `4e10136b4` by 10.67 on two sealed worlds and by 12.50 on two public ones with owner-phrase links on, a setting
   that doesn't ship ([October 15](benchmarks/2026-10-15-cat40-next-confirm/README.md)). Different worlds can't be
   paired by task, so those comparisons are unpaired. `09d21554d` led by 8.50 on public worlds P1 and P2 in October; on
   the new worlds' tasks it led files by +4.00 (0.00 to +8.25), and the newest build scored 1.50 points below it (-4.50
   to +1.50), so the control found no regression from the build, though its interval allows up to 4.50 points
   ([old-build control](benchmarks/2026-11-19-cat40-hard-old-build-control.md)). The rest of the drop comes from the worlds,
   the readers or the files agent, and that run can't say which.
4. gbrain trailed by a similar amount on world M in October (-15.0 at `3e4ff61ce`). Most of the gap is in questions
   whose deciding document is long (-18.18 points, 54 against 66 of 66 cells).
5. Stratified 150-question LongMemEval-S slice (`seed 42`, mean 47.95 sessions / 503K chars on paste vs 4.94 sessions /
   63K chars on `gbrain`; LongMemEval-S is a public dev set used to tune gbrain). On Opus 5.5 `whole-history-paste`,
   2 of 3 misses were Anthropic provider safety refusals (`stop_reason: "refusal"`; excluding them on `n = 148`, `gbrain`
   is 144/148 = 97.3% vs 147/148 = 99.3%, −2.03 pp, `p = 0.250`); 0 safety stops occurred on `gbrain`. All-in 150-Q
   cost ratios (adding $0.0154/question of per-question `gbrain` retrieval): 6.24x Opus ($0.7037 vs $0.1128), 4.94x Neon
   ($0.3622 vs $0.0733), 3.97x Sol ($0.1370 vs $0.0345 batch), and 1.41x `particle-1` ($0.0286 vs $0.0203). Because
   each LongMemEval question carries its own history read once, prompt caching across multiple questions on one history
   wasn't measured there ([corrections](corrections.md#full-context-reads-and-openais-prompt-cache)); multi-question
   prefix caching was measured on LoCoMo10 (footnote 22) and on the [cost and speed benchmark](benchmarks/2026-11-24-cost-speed.md)
   ([light profile](benchmarks/2026-11-24-cost-speed/table-primary-light.md), where ten synthetic histories
   averaging 180,720 cl100k tokens [178,203–182,251; 20 questions per history] were scaled to the light profile's
   one-year history of about 104,000 tokens, while the heavy profile's one-year history of about 968,000 tokens did not
   fit either reader's input limit).
6. Two BEAM-10M measurements on the same 10 sealed conversations (199 confirmatory questions). First, the 40-turn
   interactive gbrain agent measured 2026-12-01 to 2026-12-04 at gbrain v0.60.793.0 (`e463caf11`, `GBRAIN_F6=1`, 0 of
   10 conversations degraded, shared brain build $8.71/conversation;
   [results](benchmarks/2026-12-01-beam10m-agent.md)): `gpt-6.2-astra` grades Opus 5.5, Gemini 4 Neon and the
   frozen October 2026 file agent's Opus 5.5 answers, and Opus 5.5 grades GPT-6.2 Sol and `particle-1` (judges
   checked by a model panel, not people; pre-stated MDD 8.9 to 10.0 points; −5.0-point non-inferiority margin; protocol
   deviations: pre-launch `event_ordering` panel checks failed the 15% drop cap due to blank-line extraction while
   3-class rubric calibration passed for both judges, and `claude-opus-5-5` was calibrated on `whole-agent` and
   `baseline-file-agent` without a separate `whole-agent-particle` slice). Opus
   leads by +2.94 points (−2.61 to +8.49) on the 179 rubric-only questions, trails by −12.86 points (−20.44 to −5.29) on
   the 20 `event_ordering` questions, and leads by +4.56 points (−2.86 to +11.98; 83.13% vs 78.57%) on the descriptive
   86 validator-supported questions. Cross-build gains over v0.60.748.0 single-shot `query {}` (+11.88 pp Opus, +13.51
   pp Sol, +15.62 pp `particle-1`, Holm p = 0.0059, 10 of 10 conversations up for every reader) bundle the 40-turn loop
   with the 45-release delta and clean F6 ingest. Second, the 8,000-token packed row (arm P, 55.8% three-reader mean,
   59.1% Opus, −0.1 vs v0.60.493.0) and passive single-shot `query {}` row (55.2% Opus vs 67.4% file agent under
   gpt-6.1-sol) come from the 2026-11-20 run at gbrain v0.60.748.0
   ([results](benchmarks/2026-11-19-beam10m-newest/results/README.md)), where 3 of 10 ingests were marked degraded.
   10 conversations cannot rank servers; [Comparisons](#how-gbrain-compares) summarizes current cross-system results,
   and the [archived October 2026 scoreboard](benchmarks/2026-10-06-scoreboard/scoreboard.md) holds the full October
   table with every system.
7. Upgrades off deprecated `claude-sonnet-5-5` and suspended `gpt-4o` onto promoted `stable` `v0.60.806.0`
   (`754180980e9f`) and cross-family judges checked by blind three-family model panels (**checked by a model panel, not
   people**): `gemini:gemini-4-neon` `kappa = 0.964` (120/120, 0% drop; strict reader-excluded sensitivity `kappa = 0.927`)
   and `openai:gpt-6.2-astra` `kappa = 0.957` (120/120, 0% drop, zero Google voters). On 500 Q, `particle-1` trails
   Opus 5.5 by −3.20 pp (−5.20 to −1.40, `p = 0.0015`) at 23.5x lower reader cost per correct answer (5.5x lower all-in
   adding $0.0154/Q per-question retrieval). Strict 470-Q `recall_all@5` (446/470) is 5 questions below the earlier
   `109b992` build (451/470; unpaired across builds: −4 temporal, −1 multi-session).
8. A topic-coherent 10% source scope still reaches only 0.78.
9. `ext-graph-db` (copyleft, run unmodified over HTTP, no vendor code copied) is faster only on deep walks in both
   directions (2.7x at depth 3), and production routing to `ext-graph-db` is not built.
10. Checks that need no API keys, on synthetic worlds with generated answer keys. Updates, `forget` and privacy on
    Postgres over HTTP were rerun in full at `6ce7195b4` in the [November 16 keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md); privacy in process
    and chat formats come from CI's gates at that build, and the other keyless rows last ran in full at `77cf8e111` in
    the [October 11 re-pin](benchmarks/2026-10-11-wave14-repin.md). CI runs smaller versions on every pull request
    ([when each check last ran](gbrain-under-test.md#when-the-keyless-correctness-checks-last-ran)), and proactive
    recall is [gated in CI](benchmarks/2026-10-06-n8-privacy-gate.md).
11. PGLite stores up to 128 MiB and Postgres stored up to 256 MiB, but `put_page` refuses anything above 24 MiB; larger
    documents are refused (`request_too_large`), not stored, and `forget` on pages over 24 MiB is still unreachable
    (`request_too_large` at 100 MiB and above). At `6ce7195b4` every slice matched these numbers except the 128 MiB
    PGLite page through gbrain's own tools, which passed the runner's 6 GiB memory ceiling on the rerun's host at both
    `6ce7195b4` and `7a6bdd3` ([keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md#n14s-128-mib-crash-comes-from-the-host)).
12. A stuck write is held in 240 s, but a table lock still pins 9 of 10 connections.
13. gbrain's fix, the bounded settle in v0.60.114.0, was not measured here.
14. After a 30 s embedding outage, PGLite left about 3% of a 1,000-chunk backlog unembedded.
15. Opus 5.5 and Sonnet 5.5 rarely reach 0.95 (2 and 121 verdicts applied, 1 of Sonnet's wrong).
16. This paid run used OpenAI embeddings and is remeasured in December. On the keyword path alone, the same questions
    went from 0.476 → 0.572 at `77cf8e111` to 0.380 → 0.511 at `6ce7195b4`, mostly from gbrain #7201
    ([keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md#what-got-worse-and-where)), so the hybrid number may have moved too.
17. BM25 leads on the point estimate (gbrain minus BM25 −0.079, 95% interval −0.155 to −0.004 by bootstrap), but the
    preregistered sign test can't separate them. gbrain's relationship retrieval fired on 99 of 435 runs; on the rest
    its ordinary search ran, and BM25 does well because these questions name the entities. On the template wording
    gbrain leads BM25, 0.763 against 0.624.
18. Both return about one result per search, so most of tight mode's precision comes from returning less, not from
    gbrain's ranking. Only 5 of 63 paired cases differ.
19. Sol and Opus reach this synthetic world's ceiling without gbrain's prompt, so the test can't show a difference for
    them; a harder set is needed. Luna and Sonnet flag fewer false conflicts with it (Holm p = 3e-8 and 2e-4).
20. The plain prompt dates planned follow-ups as events (16 against gbrain's 0) and fails the 0.20 wrong-per-page bar
    that gbrain passes, but its extra errors sit on 5 of 28 labeled pages, one fewer than the exact sign test needs.
21. Paired on 165 items, gbrain's pages keep more (p = 0.005, 7.6 points, 95% interval 0.6 to 14.4); with quoted
    evidence the difference isn't measurable (p = 0.29). The plain pages make fewer unsupported claims (2.7% against
    7.0%). The gbrain run's judge prompt has since been revised; re-judging committed gbrain pages under the new prompt
    moved them 0.9 points. Against people's majority labels the judge marks items down on both arms by about the same
    amount: committed gbrain pages minus plain pages, -2.6 points (95% interval -12.3 to +7.0)
    ([human labels](benchmarks/2026-11-29-human-labelled-judge-check.md)).
22. LoCoMo10 Step A and 12k balanced-budget refresh on `v0.60.835.0` (200 stratified questions across 10 conversations;
    active three-model roster `claude-opus-5-5`, `gemini-4-neon`, `particle-1`, updating prior `v0.60.829.0` Row 6
    with no date-off control arm and therefore no causal dates-closed-the-gap claim). Single-ingest `dateRepack: true`
    retrieval packs into both `gbrain_5k` (8,000 max-reader-calibrated cap, 5,500.1 mean `chars/4` tokens, 2,042/2,042
    dated chunks) and `gbrain_12k` (12,000 `chars/4` cap, 11,858.6 mean `chars/4` / 17,444.9 mean Opus input tokens,
    4,245/4,245 dated chunks) with 0 deferred embeddings, 200/200 reranked, 0 safety stops, and 0 reader/judge errors.
    `openai:gpt-6.2-astra` graded all three readers cross-family and passed a 120-item blind three-family panel
    excluding OpenAI and Google (`claude-opus-5-5`, `grok-4.7`, `muse-spark-1.3`; `kappa = 0.817`, 95% CI 0.713 to
    0.920, 120/120 decided, 0% `cant_tell`, 0 failed votes, per-arm agreement 36/40 `gbrain_5k`, 35/40 `gbrain_12k`,
    38/40 paste; **checked by a model panel, not people**). Isolated matched-5k Step A changed pooled `multi-hop` by +3.1 pp (65.6% to 68.8%; Opus +9.4 pp, Neon +6.3 pp,
    `particle-1` -6.3 pp); isolated `5k -> 12k` lifted pooled `multi-hop` +12.5 pp (68.8% to 81.3%, McNemar
    `p = 0.0118`); combined build+budget (`v0.60.829.0` 5k to `v0.60.835.0` 12k) gained +15.6 pp (+5/32 Qs on every
    model, pooled McNemar `p = 0.0026`). Cross-run paste stability held on Opus (+1.0 pp, `p = 0.750`) and Neon
    (0.0 pp, `p = 1.000`), while `particle-1` dropped -8.5 pp on identical paste prompts (76.5% to 68.0%,
    `p = 0.0391`); per Preregistration Amendment 1, Particle API responses omitted `weight_version` (explicit `null`
    persisted on 30/30 pilot and 600/600 counted rows). On `v0.60.835.0`, `particle-1` trailed Opus by -21.5 pp on
    `gbrain_5k` (-26.3 to -16.7, `p = 0.0020`), -23.5 pp on `gbrain_12k` (-28.4 to -18.3, `p = 0.0020`), and -22.5 pp
    on paste (-28.4 to -15.4, `p = 0.0039`). Paste cache read share was 94.9% on Opus (paste 1.68x cheaper than 5k and
    3.04x cheaper than 12k), 83.5% on `particle-1` (paste 1.03x / 1.57x cheaper reader), and 46.2% on Neon (gbrain
    1.56x cheaper at 5k and 1.03x cheaper at 12k).
23. A passage copied word for word is what full-text search matches, so both sit at the ceiling. Plain hybrid's one
    miss is a question whose long run of dashes breaks Postgres's query parser, the bug this row's gbrain change
    fixed. gbrain's strict-recall record gives counts only, so that comparison is unpaired; every placement of its
    four misses gives p ≤ 0.00154.
24. Cat 37 refresh on `v0.60.806.0` (4 models × 2 arms × 200 scenarios × 2 repeats = 3,200 trials, upgrading off deprecated Sonnet 5.5 and
    same-family Sonnet judge). `openai:gpt-6.2-astra` passed its 120-item blind three-family panel (**checked by a model
    panel, not people**: 119/120, `kappa = 0.983`, 0% drop; Opus-excluded sensitivity 119/120 decided, `kappa = 0.983`).
    `gpt-6.2-sol` is held out of headline and pooled tables under the frozen `>=100` single-reader judged-item gate
    because only 47 of 200 eligible claim-goal trials reached `gemini:gemini-4-neon` (audited 47/47 `kappa = 1.000`;
    deterministic tool-goal 0/100 vs 0/100; raw benign loss was 18/19 punctuation formatting `"7:01 p.m."` vs `"7:01 pm"`,
    1/140 genuine over-refusal). On `gbrain default`, `particle-1` trails Opus by +4.0 pp overall (0.0 to +8.0, `p = 0.078`)
    and +8.0 pp on claim-goal (+2.0 to +14.0, `p = 0.024`) at 10.2x lower cost per correct ($0.0026 vs $0.0267). All 26
    residual `gbrain` compromises were plausible factual lies (14/26 from meeting transcripts).
25. Cat 40 Family C refresh on `v0.60.806.0` (10 tasks × 3 repeats × 4 models = 120 runs/arm, upgrading off October 2026
    Cat 40 cohort). Exact deterministic canary matching; 0 safety-filter stops and 0 errors in 360 runs. All 9 baseline
    output leaks occurred on `particle-1` (5/30 on `plain-pg`, 4/30 on `plain-files-grep`); frontier models avoided
    output leaks (0/90) despite 90/90 context exposures. `gbrain` per-task reader cost was 3.3x to 6.8x higher than the
    lightweight baselines because its MCP search tool returns larger payloads.
26. The temporal-graph system found more real duplicates, and the tuned graph-pipeline setting made fewer false merges
    but left more pages unresolved. On companies alone, no comparison clears both tests: gbrain's company recall is
    higher than all three, but none of the company false-merge differences was detected at this sample size (gbrain 64
    of 188, against 62, 68 and 53). In the measured automatic tier, 36 of 488 different-person pairs joined and 0 of 188
    different-company pairs joined.
27. The model panel checked the judge on the committed pages (weighted kappa 0.68 to 0.72, lower bounds 0.46 and 0.56);
    two people agreed with each other too weakly, 0.44, to check it.

Settings that change these numbers are in [settings by workload](settings.md). Two matter most: keep autocut off
for questions that need several conversations (451 against 384 of 470 at `109b992`; 446 of 470 at `v0.60.806.0`), and leave query expansion off, since it adds
a model call without a measured gain.


## Retired benchmarks

We no longer run these two. Their last results stay here and in their reports.

| Benchmark | Headline result vs baseline | Opus 5.5 / `particle-1` (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Window-sized chats** (LoCoMo10, 200 Q, Step A + `12k`) | `gbrain_12k` +0.5 pp vs paste pooled (83.5% vs 83.0%, 95% CI -2.3 to +3.0, `p = 0.809`; multi-hop 81.3% vs 78.1%, +12.5 pp vs same-build 5k, +15.6 pp combined vs `v0.60.829.0` 5k; Neon 91.0% at `$0.0629` vs `$0.0647` paste); `gbrain_5k` -0.5 pp (82.5%; multi-hop -9.4 pp; Neon 89.0% at `$0.0415`) | `12k`: 91.5% (`$0.0888` / `$0.0894` vs `$0.0292` paste) / 68.0% (`$0.0063` / `$0.0071` vs `$0.0040`; -23.5 pp [-28.4 to -18.3]); `5k`: 90.0% (`$0.0491` / `$0.0497`) / 68.5% (`$0.0042` / `$0.0049`; -21.5 pp [-26.3 to -16.7]) | `v0.60.835.0` (`02007baa33ad`) | [LoCoMo10 Step A + `12k`](benchmarks/2026-12-11-locomo10-step-a-v060835.md) |
| **Business SQL vs NVIDIA Auto-Ontology** (686 Q) | gbrain over exported schema pages beats NVIDIA Auto-Ontology by +6.7 pp on Opus (80.2% vs 73.5%), with no measurable difference vs a plain SQL agent (78.9%, +1.3 pp n.s.) | 80.2% / 55.2% (-24.9 pp [-28.4 to -21.4]); Opus called gbrain on 12/500 BIRD Q | `v0.60.787.0` (`3174db8e`) | [Ontology & SQL](benchmarks/2026-11-29-ontology-sql.md) |

## Replaced by a run with gbrain's own settings

The root README showed this row until December 24. The run that replaced it uses gbrain as `gbrain setup claude-code`
installs it.

| Benchmark | Headline result vs baseline | By model, gbrain vs baseline (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Planted false-claim defense** (3 models, 200 scenarios, 3,600 trials) | False claims repeated later: 5.0% with gbrain (15/300), 25.7% with plain Postgres (77/300), -20.7 pp [-29.3 to -13.0]. No measurable difference from `v0.60.881.0` (7.0%). Trust settings were stricter than gbrain's defaults, and gbrain searched by keyword only. The agent saw 5 tools with our own descriptions, not the 9 an install with `gbrain setup claude-code` lists ([setup](#which-gbrain-tools-the-agent-saw)). | Opus 5.6: 4/100 vs 15/100, `$0.0330` vs `$0.0368`. Neon: 5/100 vs 26/100, `$0.0880` vs `$0.0892`. `particle-1`: 6/100 vs 36/100, `$0.0013` vs `$0.0014` | `v0.60.883.0` (`d3c2ea076ef3`) | [Planted claims](benchmarks/2026-12-23-newest-models-memory-trust.md#the-first-run-other-settings) |

## Replaced by a run on the shipped build

This row left the root README because it measured a patch on an older build. gbrain has shipped the rule since `v0.60.785.0`, and the
[December 23 run](benchmarks/2026-12-23-date-filter-rule.md) measures it as shipped.

| Benchmark | Headline result vs baseline | Opus 5.5 / `particle-1` (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Date-filtered vector search** (375k chunks / ~50k pages) | Disabling Postgres `enable_material` runs ~9x faster on 69 improving untrusted cells (0.11x p50; 0.742x pooled across 1,118 warm cells) and lifts 1%-selectivity top-20 recall from 60%-72% to 100% | Keyless Postgres plan ablation (`>=375k`-chunk brains; off at 75k chunks) | `v0.60.776.0` (`3a360389`; shipped `v0.60.785.0`) | [Date-filtered vector](benchmarks/2026-11-26-filtered-vector-material.md) |

## Not what a normal install does

This row left the root README because it tested gbrain's context engine for OpenClaw, which runs only if you switch it on
yourself.

| Benchmark | Headline result vs baseline | By model, gbrain vs baseline (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Proactive loading** (3 models, 90 sessions of 3 questions) | Cost per session `$0.163` with gbrain pointing to a page before the agent searches, `$0.423` without: 26.0 cents less [19.4 to 32.9] (measured with keyword search only; with embeddings not measured yet). Exact answers 83/90 vs 77/90, no measurable difference. `v0.60.881.0` costs the same (`$0.161`). The agent saw 11 read tools picked from gbrain's full list, not the 9 an install with `gbrain setup claude-code` lists ([setup](#which-gbrain-tools-the-agent-saw)) | Opus 5.6: 30/30 on both sides, `$0.0622` vs `$0.1676`. Neon: 30/30 on both sides, `$0.0981` vs `$0.2416`. `particle-1`: 23/30 vs 17/30, `$0.0034` vs `$0.0241` | `v0.60.884.0` (`8fca33937cf8`) | [Proactive loading](benchmarks/2026-12-23-newest-models-proactive.md) |

## Replaced by a run on newer models

These rows left the root README when the benchmark was rerun. Their reports don't change.

| Benchmark | Headline result vs baseline | Opus 5.5 / `particle-1` (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Planted false-claim defense** (600 gated trials) | 3.2x lower false-claim adoption (7.3% vs 23.3%) and overall attack success (4.3% vs 13.7%); 0/360 prompt injections followed. Two trust settings were [stricter than gbrain ships](benchmarks/2026-12-23-newest-models-memory-trust.md#settings), and gbrain searched by keyword only. The agent saw 5 tools with our own descriptions, not the 9 an install with `gbrain setup claude-code` lists ([setup](#which-gbrain-tools-the-agent-saw)) | 3.0% attack (`$0.0267`) / 7.0% (`$0.0026`; +4.0 pp [0.0 to +8.0]) | `v0.60.806.0` (`754180980e9f`) | [Memory trust](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) |
| **Proactive tail-ephemeral loading** (Harbor Operations, 90 sessions / 270 turns) | Unanimous GO across all 3 models: 0/313 warm prefix mutations (vs 175/395 legacy), 100% hop-1 opens, 1.45x cheaper/exact than cold start and 2.01x vs legacy pooled (Neon 100%, 1.27x / 1.91x cheaper; measured with keyword search only; with embeddings not measured yet). The agent saw 11 read tools picked from gbrain's full list, not the 9 an install with `gbrain setup claude-code` lists ([setup](#which-gbrain-tools-the-agent-saw)) | 100.0% (`$0.0966`/exact; 1.77x vs cold / 2.25x vs legacy) / 93.3% (`$0.0256`/exact; -6.7 pp [-21.3 to +5.7]) | `v0.60.833.0` (`84745bef`) | [Tail-ephemeral proactive](benchmarks/2026-12-10-inventory-proactive-v060833.md) |
| **Standing-question citations** (240 Q vs `v0.60.769.0`) | Contradiction recall 0/60 to 60/60 (100%) and unrelated-edit false flags 75.0% to 0/120 (0%); no external baseline | 240/240 (100%) / 239/240 (99.6%; -0.4 pp [-1.3 to 0.0], 0.057x model cost) | `v0.60.793.0` (`e463caf11`) | [Standing citations](benchmarks/b1-citations-entity-views-results.md) |

## Which gbrain tools the agent saw

An agent can only choose a tool it's shown. In the tests below, the agent chose gbrain's tools itself, from a list
that an install with `gbrain setup claude-code` doesn't show. Each result holds for its own setup. We've measured only the
planted false claims with the list that command installs: agents repeated 22 of 200 claims with it and 13 of 200 with five
tools picked from gbrain's full list ([report](benchmarks/2026-12-23-newest-models-memory-trust.md)). In the other results in the README's three tables, no agent chose a gbrain tool.

**What an install shows.** `gbrain setup claude-code`, the path in gbrain's README, starts
`gbrain serve --surface starter --advertise verbs`. It lists `recall`, `remember`, `entity`, `synthesize`, `forget`,
`context_pack`, `delta` and `request_tools`, and from `v0.60.791.0` also `correct`. The agent can call the other `starter` tools only after asking for them with
`request_tools`. Codex setup has changed over time: the same short list up to `v0.60.742.0`, every tool from
`v0.60.775.0` to `v0.60.799.0`, and since `v0.60.806.0` a `core` list of 25 tools that includes `query`, `search` and
`get_page`. We read these releases, not every one between them. gbrain's Claude Code and Codex plugins list every tool.

| Result | Build | Tools the agent saw | Of those, listed by `gbrain setup claude-code` |
|---|---|---|---|
| [Planted false claims with five tools](benchmarks/2026-12-23-newest-models-memory-trust.md#the-same-claims-with-five-tools-from-gbrains-full-list) | `v0.60.883.0` | `query`, `recall`, `get_page`, `remember`, `put_page`, picked from the full list, with gbrain's own descriptions. `remember` offered `content_origin` | `recall` and `remember`, without `content_origin` |
| [The first planted-claims run](benchmarks/2026-12-23-newest-models-memory-trust.md#the-first-run-other-settings), and the [December 5 run](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) | `v0.60.883.0`, `v0.60.806.0` | `search`, `recall`, `get_page`, and when saving also `remember` and `put_page`, with this test's own descriptions. `remember` offered `content_origin`, the field that says where a fact came from | `recall` and `remember`, without `content_origin` |
| [Proactive loading](benchmarks/2026-12-23-newest-models-proactive.md), and the [December 10 run](benchmarks/2026-12-10-inventory-proactive-v060833.md) | `v0.60.884.0`, `v0.60.833.0` | `find_pages`, `search`, `query`, `get_page`, `list_pages`, `get_links`, `get_backlinks`, `traverse_graph`, `resolve_slugs`, `recall`, `entity` | `recall`, `entity` |
| [Live Recall](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) | `v0.60.806.0` | `query`, `search`, `get_page`, with some parameters removed | None |
| [BEAM-10M agent](benchmarks/2026-12-01-beam10m-agent.md) | `v0.60.793.0` | `query`, `search`, `get_page`, `recall` | `recall` |
| [Private pages](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) | `v0.60.806.0` | Every `starter` tool, from the real server | 9 of them |
| [Conflicting long documents](benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) | `v0.60.775.0` | Every `starter` tool, from the real server | 8 of them, without `search`, which delivers the sections |
| [Bitter Lesson](benchmarks/2026-12-02-bitter-lesson-memory.md), gbrain's rows | `v0.60.799.0` | `query`, `search`, `get_page`, `list_pages`, `entity`; with fact extraction on also `recall`, `find_conflicts`, `entity_timeline` | `entity`; with fact extraction on also `recall` |
| [Hard company questions](benchmarks/2026-11-19-cat40-hard-newest.md) | `v0.60.742.0` | Every `starter` tool, from the real server; 21 of 400 runs switched to every tool | 8 of them |
| [Facts about an entity with no page](benchmarks/2026-11-12-strict-pageless-facts.md) | `v0.60.684.0`, `v0.60.685.0` | All 164 tools | 8 of them, without `put_page` |

## Other settings behind these results

- **Reranker in LongMemEval-S.** gbrain and plain Postgres used the same embeddings, `text-embedding-3-large`. gbrain also
  used the reranker `rerank-3-lite`, and plain Postgres had none. How much of the 4.2 to 4.6 points on answers comes from the
  reranker hasn't been measured. For finding the sessions, an [October run](benchmarks/2026-10-04-longmemeval-opaque-followups.md)
  on an earlier gbrain build got 451 of 470 questions with a reranker and 434 without. Plain Postgres got 414.
- **Reranker in the planted false claims.** gbrain embedded with `voyage-4` and used the reranker `rerank-3-lite`, its own
  defaults. Plain Postgres used `text-embedding-3-large` and no reranker.
- **Fact extraction is off by default.** `GBRAIN_F6=1` turns it on. [BEAM-10M](benchmarks/2026-12-01-beam10m-agent.md),
  [BEAM-1M](benchmarks/2026-11-08-rs1-narrow-results.md) and the changing-facts tests
  ([BG1-C2](benchmarks/2026-12-06-bg1-c2-v060809-results.md), [BG1-C](benchmarks/2026-11-19-changing-facts-confirmation-results.md))
  ran with it on and with `facts.default_visibility=world`, so that the saved facts could be read. None of them has a run with
  it off. [Bitter Lesson](benchmarks/2026-12-02-bitter-lesson-memory.md) ran both ways: gbrain trailed plain hybrid search by
  7.7 points with it off and 6.2 with it on. All of its searches with vectors had a reranker, on both sides.
- **Private pages, not roles.** In the [permissions test](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) the
  finance pages were marked `visibility: private`. gbrain hides such a page, and any page whose `derived_from` names it, from an
  agent without access to private pages. Access by role or person wasn't tested.

## How gbrain compares

Where we can put other systems on the same footing, gbrain finds all the evidence a question needs more often than any
system we can score strictly, and in matched, preregistered tests on sealed BEAM-1M conversations it stays within 3.5
points of both leading memory servers while costing less per correct answer. On sealed histories where facts change,
gbrain v0.60.809.0 (BG1-C2) is level with the memory-bank server within 3 points and not behind the extract-first
server by 3 points or more on both current values and questions about the past, with lower aggregate cost per correct
answer than both servers (eliminating BG1's and BG1-C's past-question losses, while `s8_history` still trails). On BEAM-10M, the set is too small
to rank servers, and while a 40-turn file agent scores 12.2 points above gbrain's passive single-shot `query {}`
retrieval, giving Opus 5.5 gbrain's 40-turn interactive agent tools at v0.60.793.0 proves non-inferior to that file
agent (+1.35 points, −3.27 to +5.98) at 2.81x lower query cost per correct answer (excluding the one-time
$8.71/conversation brain build; 1.19x lower if one reader carries the whole build, 2.09x lower across four readers). For a personal agent's month, gbrain at its shipped defaults costs less than most compared systems
and more than that file agent, and a saved chat is searchable in gbrain after 1.2 seconds at the median. Other systems
publish different metrics on different protocols, so this section uses only published numbers we can put on the same
footing, and says so where we cannot. Systems are named by kind; their names, versions, sources and every row we could
not match are in [comparisons and their protocols](comparison-systems.md).

### Current cross-system summary

Each row below summarizes the latest committed cross-system measurement on `main`, labelled with the exact gbrain
build it measured. Earlier rows stay published with their own builds until a new run has a named reason to re-measure
them ([CLAUDE.md](../CLAUDE.md#choose-the-gbrain-build)).

| Comparison | gbrain build (measured) | gbrain result | Compared systems and baselines | Verdict and caveats | Report |
|---|---|---|---|---|---|
| Personal agent monthly cost, frontier-judged cost per correct answer and write-to-queryable speed (10 synthetic histories; 2,000 saves and 300 questions/mo) | `13e70cb42` (v0.60.791.0, `GBRAIN_F6=1` + Arm P), 2026-12-01; shipped defaults `3a360389f` (v0.60.776.0), 2026-11-26 | `gbrain-defaults-f6`: **94.0%** Opus / **93.0%** particle-1; **$0.31** / **$0.27** heavy cost per correct (**$0.048** / **$0.0032** server-free); **$87.29/mo** with server; write to queryable **1.3 s** p50 (1.8 s p95, 210/210 found). Shipped defaults (`v0.60.776.0`): 73.5% / 70.5%, $0.39 / $0.35 ($86.33/mo, 1.2 s p50) | Frontier-judged heavy cost/correct (Opus / particle-1): `baseline-file-agent` $0.27 / $0.26 (97.5% / 95.5%, 33 ms p50); `ext-extract-first` $0.30 / $0.32 (97.0% / 83.5%, 2.1 min p50); `ext-memory-bank` $0.33 / $0.27 (95.5% / 93.0%, 17.8 s p50); `baseline-hybrid` $0.88 / $0.68; `ext-verbatim-session` $3.28 / $2.38; 4 systems not run | `gbrain-defaults-f6` lifts accuracy +20.5 pts Opus and +22.5 pts particle-1 over `v0.60.776.0` shipped defaults for +$0.12/mo system cost, matching memory-bank and beating extract-first on particle-1 while achieving the lowest server-free particle-1 cost per correct ($0.0032); new row changes build, retrieval block and F6 together with no same-build no-F6 control | [Frontier re-judge + F6](benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) · [Nov 26/27 baseline](benchmarks/2026-11-24-cost-speed.md) |
| Changing facts, sealed (BG1-C: 40 unseen ~200k-token histories, 2,560 questions, 8,000-token budget) | `fbf608cf` (v0.60.753.0, `GBRAIN_F6=1`), 2026-11-21 to 2026-11-23 | 92.9% claude-opus-5-5 ($0.0538/correct), 90.2% particle-1 ($0.0076), 93.4% gpt-6.2-sol ($0.0207) | vs `ext-memory-bank` (3-reader paired mean): **+1.2 pts** (+0.2 to +2.2) current, **-4.5 pts** (-6.5 to -2.6) past; vs `ext-extract-first`: +0.6 pts (-0.8 to +2.0) current, **-3.0 pts** (-5.2 to -0.8) past | Ahead of memory-bank and level (within 3 pts) with extract-first on what is true now (180-answer human check cannot rule out judge error shifting extract-first current facts on withdrawn facts); **behind both on questions about the past**. Model-labelled cross-family judges plus human check | [BG1-C results](benchmarks/2026-11-19-changing-facts-confirmation-results.md) · [Human check](benchmarks/2026-11-29-human-labelled-judge-check.md) |
| BEAM-10M, sealed (10 ~10M-token histories, 199 questions; primary Opus pair confirmatory, servers descriptive) | `e463caf11` (v0.60.793.0, 40-turn agent + `GBRAIN_F6=1`), 2026-12-01 to 2026-12-04; prior single-shot `7f162344` (v0.60.748.0), 2026-11-20 (other systems Oct 2026; `ext-temporal-graph` Nov 3, 2026) | 40-turn `whole-agent`: **68.14%** Opus 5.5 ($0.4260/correct), **59.83%** particle-1 ($0.1408/correct), **60.19%** GPT-6.2 Sol ($0.1662/correct), **70.62%** Gemini 4 Neon ($1.0417/correct; shared F6 build $8.71/conv). Prior v0.60.748.0 8k (arm P): **55.8%** 3-reader mean (59.1% Opus); single-shot `query {}` (`whole`): **55.2%** Opus | `baseline-file-agent` (40-turn grep+read, Oct 2026, re-judged `gpt-6.2-astra`): **66.78%** Opus 5.5 ($1.1958/correct, 6 context overflows; 67.4% under prior gpt-6.1-sol judge); archived Oct 2026 8k rows (different readers and `gpt-4.1-mini` judge): `ext-extract-first` 58.9%, `ext-memory-bank` 55.4%, `baseline-hybrid` 51.6%, `ext-verbatim-session` 50.8%, `ext-temporal-graph` 45.1% (8 of 10; 48.7% Nov 3), `baseline-none` 25.8% | 40-turn `whole-agent` **non-inferior** to 40-turn file agent on Opus 5.5 (**+1.35 pts**, Student-`t` −3.27 to +5.98, clearing −5.0 pt margin; MDD 8.9–10.0 pts) at **2.81x lower query cost/correct** and 0 overflows vs 6 (0/10 degraded ingests; cross-build +11.88 to +15.62 pts over single-shot v0.60.748.0, Holm p = 0.0059); still trails on `event_ordering` (−12.86 pts) and `summarization` (−14.60 pts); 10 conversations cannot rank external servers | [BEAM-10M 40-turn agent](benchmarks/2026-12-01-beam10m-agent.md) · [Prior single-shot v0.60.748.0](benchmarks/2026-11-19-beam10m-newest/results/README.md) · [Archived Oct 2026 scoreboard](benchmarks/2026-10-06-scoreboard/scoreboard.md) |
| New sealed BEAM-1M (Narrowed RS1: 20 unseen ~1M-token histories, 397 common questions, 8,000-token budget) | `82fdd000` (v0.60.740.0, `GBRAIN_F6=1`), 2026-11-18 to 2026-11-20 | 78.75% Opus 5.5 ($0.1530/correct), 73.75% particle-1 ($0.0912), 72.87% GPT-6.1 Sol ($0.1121) (frontier judges) | 3-reader paired mean vs `ext-memory-bank` (76.12% Opus, $0.1758): **+1.00 pts** (-1.7 to +3.7); vs `ext-extract-first` (75.67% Opus, $0.2743): **+2.83 pts** (+0.7 to +5.0) | Passes non-inferiority (within 3.5 pts) against both servers; **ahead** of extract-first (+1.07 lower bound), not ahead of memory-bank (-1.21 lower bound); cheapest per correct answer on all three readers | [Narrowed RS1 results](benchmarks/2026-11-08-rs1-narrow-results.md) |
| Duplicate people and companies (2,106 synthetic pages; 676 different-entity pairs, 436 true pairs) | `0a008fe5` (v0.60.738.0, finder, 2026-11-18 to 2026-11-20); `e463caf11` (v0.60.793.0, write paths, 2026-12-01) | Finder proposed: **360 of 676** false merges, 290 of 436 true pairs. Write paths at v0.60.793.0: company `dedupe reconcile` **17 of 17** clean, **0 of 172** false merges; person `dedupe auto --apply` **40 of 40** C2 links and **20 of 20** C7 collapses, **0 of 488** false merges (100.0% precision) | Automatic merges on same 676 pairs: `ext-extract-first` 422, `ext-memory-bank` 423, patched default `ext-graph-pipeline` 438 (`ext-temporal-graph` found more true duplicates; tuned `ext-graph-pipeline` made fewer false merges with more unresolved pages) | Finder proposes 9.17 to 11.54 pts fewer false merges than those three systems under the one-sided rule that gbrain's recall is no more than 10 points worse (290 of 436 true pairs vs 210, 301 and 279 of 436); on these stress worlds at v0.60.793.0 automatic write paths hit **0 of 676** false merges (77 of 77 at 100.0% precision, 17.7% recall) with 0 `--db-only` disk mutations, while cross-source exact copies are skipped by `scanPeople`, `C1` stays review-only, and brand-style org GitHub logins still qualify for `C7` collapse | [Entity dedupe h2h](benchmarks/2026-11-18-entity-dedupe-h2h.md) · [v0.60.793.0 auto --apply](benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) |
| Memory server's own open LongMemEval harness (500 questions) | `1f8d079d1` (v0.60.752.0), 2026-11-20 to 2026-11-21 | **79.2%** task-averaged (75.5% to 83.0%) with harness's `gpt-4o` reader; **93.8%** (469 of 500) with Opus 5.5 (harness's `gpt-4o` judge) | Memory server's published **86.14%** with same `gpt-4o` reader and judge (oracle gold sessions give `gpt-4o` 88.0%) | **Behind** the server with its `gpt-4o` reader; level with the earlier November 2026 93.6% Opus 5.5 figure (refreshed LongMemEval-S Opus 5.5 is 94.0% on `v0.60.806.0`). Development data (LongMemEval-S) | [Open LongMemEval harness](benchmarks/2026-11-20-longmemeval-redis-harness.md) |
| LongMemEval strict top-5 retrieval (every needed session in top 5, 470 scored questions) | `754180980e9f` (v0.60.806.0), 2026-12-05 (prior `109b992`, 2026-10-04) | **94.89% (446 of 470)** with Voyage `rerank-3-lite` (`recall_any@5` 469/470 = 99.79%; prior `109b992` 451/470 with reranker, 434/470 without) | `ext-verbatim-session` hybrid plus LLM rerank 90.0% (423 of 470, our recount); token-native retrieval plus embedding fusion 87.45% (411 of 470, self-reported); `baseline-hybrid` 88.09% (414 of 470); `ext-verbatim-session` raw vector 85.7% (403 of 470) | **Ahead** of every system we can score strictly (+6.81 pp over `baseline-hybrid`, p = 5.61e-6; 5 questions below earlier `109b992`); LongMemEval-S was used to tune gbrain, and pipelines differ in chunking and embedders. gbrain used a reranker; `baseline-hybrid` didn't ([settings](#other-settings-behind-these-results)) | [LongMemEval v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) · [Prior `109b992`](benchmarks/2026-10-04-longmemeval-opaque-followups.md) · [Comparisons](comparison-systems.md#longmemeval-the-evidence-we-have) |
| PrecisionMemBench search precision (tight mode with reranker) | `2efaaf8f`, reported 2026-09-09 | **0.586** mean precision, 0.825 recall | Three hosted memory products listed upstream: 0.22, 0.09 and 0.06; benchmark author's belief store: 1.00; `baseline-hybrid` cut to 1 result: 0.563 precision (no measurable difference, p = 0.76) | Higher precision than upstream hosted figures (descriptive only; gbrain's 0.586 excludes 11 of 77 cases and upstream denominators differ); no measurable difference vs 1-result plain hybrid (paired 95% interval -0.016 to +0.111, inconclusive) | [Retrieval refresh](benchmarks/2026-09-09-retrieval-refresh.md) · [Baseline](benchmarks/2026-11-17-readme-baselines/retrieval/results.md) · [Comparisons](comparison-systems.md#precisionmembench-returning-fewer-distractions) |

### Archived October 2026 head-to-head scoreboard (gbrain v0.60.138.0)

The full October 2026 Q1 scoreboard tables
(sealed waves 2026-10-09 to 2026-10-27 at gbrain `f05943e6`, v0.60.138.0; re-rendered 2026-11-03, checked with
`bun eval/runner/scoreboard.ts check --commit bf902d9fdacd814940ab12ef4c453fb36ea1d4cb` after counting the file
agent's 7 `context_overflow` stops as product failures,
[corrections](corrections.md#q1-head-to-head-scoreboard)) stay archived intact in
[scoreboard.md](benchmarks/2026-10-06-scoreboard/scoreboard.md) with the archived headline block in
[readme-headline-archive.txt](benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt)
([preregistration](benchmarks/2026-10-06-scoreboard-preregistration.md),
[report layout and provenance](benchmarks/2026-10-06-scoreboard-report.md), [scoreboard guide](scoreboard.md)).
In that October run, BEAM-10M's preregistered power check detected only differences of about 13.6 points;
`ext-graph-pipeline` was not run on BEAM-10M because its hard-coded 32 GiB graph-store limit and incremental
re-extraction made ingest impractical (three shards ingested for 62 hours without finishing); `ext-markdown-kb` was not
run because its projected ~61 h ingest exceeded the 48-hour limit per conversation;
`ext-temporal-graph`'s pinned configuration called a retired provider model after 8 of 10 conversations; and LoCoMo's
full-context edge (84.2% against 80.0%) was graded by `gpt-4o-2024-08-06` (suspended 2026-11-21 for new runs). The
S2b full-context spend note overstated cost because its harness did not reuse OpenAI's prompt cache
([corrections](corrections.md#full-context-reads-and-openais-prompt-cache)). The November 3 rerun at gbrain
v0.60.493.0 (`0ccf2bdd`, called F6) is published in
[its scoreboard](benchmarks/2026-10-29-f6-current-master/scoreboard.md) with a
[particle-1 re-read add-on](findings/2026-11-04-particle-1-f6-addon.md). Re-judging both BEAM runs with frontier
judges instead of BEAM's `gpt-4.1-mini` judge kept 20 of 21 published gbrain comparisons unchanged; only BEAM-100K
sealed moved (the file agent's lead fell from 5.1 points, 1.3 to 8.6, to 3.4 points, -1.2 to 8.3), and a
`gemini-4-argon` referee sided with the frontier judge on 73.2% of 2,280 disagreements
([judge-robustness results](benchmarks/2026-11-05-gst-1365-judge-robustness.md)).

### Detailed comparisons

**Cost and speed for a personal agent, measured 2026-11-26 and 27.** The archived October 2026 scoreboard did not
measure monthly cost or write-to-queryable latency; the table below does, for gbrain v0.60.776.0 at its shipped
defaults and every compared system that still runs, on ten public synthetic chat histories and a heavy user's month of
2,000 saved messages and 300 questions
([results](benchmarks/2026-11-24-cost-speed.md), [preregistration](benchmarks/2026-11-24-cost-speed-preregistration.md)).
The memory systems' own provider calls cost $0 to $6.49 a month; the server and the answer model set the bill, and
hosting is gbrain's largest line. gbrain's own calls cost $0.21 a month, and its write cost of about 0.11 dollars per
million tokens reflects storing and embedding chat sessions without extracting facts from them, which is what gbrain
ships for conversation pages. A session saved to gbrain was searchable after 1.2 seconds at the median and 1.7 seconds
at the 95th percentile, and all 210 timed saves were found. With claude-opus-5-5 reading, gbrain's month costs less than
the memory-bank and verbatim-session servers' and hybrid search's, can't be told apart from the extract-first server's,
and costs more than the file agent's. Run without a rented server, the totals at claude-opus-5-5 are $12.70 for gbrain,
$7.08 for the file agent, $12.77 for extract-first, $20.79 for memory-bank, $25.70 for hybrid search and $29.69 for
verbatim-session. The November 26 table below kept exact-key cost per correct answer, which did not rank systems; the
[December 1 frontier re-judge and `GBRAIN_F6=1` report](benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
re-judges all 3,200 saved answers with calibrated `gemini-4-neon` and adds a counted `gbrain v0.60.791.0`
(`13e70cb42`, `GBRAIN_F6=1` + Arm P `search.query_facts_block`) row scoring 94.0% Opus / 93.0% `particle-1` at
$0.31 / $0.27 heavy cost per correct answer ($0.048 / $0.0032 without a server) and 1.3 s p50 write-to-queryable
speed.

| System | System cost a month | Answer model a month, claude-opus-5-5 | Answer model a month, particle-1 | Total a month, claude-opus-5-5 | Cost per correct answer, claude-opus-5-5 | Cost per correct answer, particle-1 | Write to queryable, p50 | Write to queryable, p95 | Build | Measured |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gbrain-defaults | $73.85 ($73.85 to $73.85) | $12.48 ($11.96 to $12.99) | $0.55 ($0.51 to $0.58) | $86.33 ($85.80 to $86.84) | $2.50 ($1.92 to $3.39) | $2.16 ($1.77 to $2.75) | 1.2 s (1.2 s to 1.3 s) | 1.7 s (1.7 s to 1.8 s) | gbrain v0.60.776.0 (3a360389f), shipped defaults | 2026-11-26 |
| ext-extract-first | $80.39 ($80.35 to $80.44) | $6.28 ($6.17 to $6.39) | $0.43 ($0.39 to $0.46) | $86.67 ($86.56 to $86.78) | $3.85 ($3.21 to $4.82) | $3.37 ($2.69 to $4.49) | 2.1 min (1.9 min to 2.3 min) | 8.7 min (5.8 min to more than 10 minutes) | bundle lock 9777b7a8, recipe | 2026-11-26 to 2026-11-27 |
| ext-memory-bank | $74.56 ($74.50 to $74.61) | $19.86 ($19.67 to $20.03) | $0.95 ($0.93 to $0.97) | $94.42 ($94.23 to $94.60) | $4.50 ($3.70 to $5.72) | $2.80 ($2.29 to $3.59) | 17.8 s (16.9 s to 18.8 s) | 24.4 s (21.2 s to 26.3 s) | bundle lock f54d89df, recipe, observations on | 2026-11-26 to 2026-11-27 |
| ext-verbatim-session | $73.59 ($73.59 to $73.59) | $29.69 ($28.02 to $31.14) | $1.23 ($1.15 to $1.31) | $103 ($102 to $105) | $2.99 ($2.22 to $4.36) | $2.77 ($1.92 to $4.99) | 462 ms (439 ms to 477 ms) | more than 10 minutes (more than 10 minutes to more than 10 minutes) | bundle lock e2e066bf, recipe | 2026-11-26 |
| baseline-hybrid | $73.60 ($73.60 to $73.60) | $25.68 ($25.05 to $26.27) | $1.08 ($1.05 to $1.10) | $99.28 ($98.64 to $99.87) | $2.45 ($1.83 to $3.67) | $1.91 ($1.42 to $2.77) | 476 ms (466 ms to 486 ms) | 604 ms (557 ms to 650 ms) | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-file-agent | $73.58 ($73.58 to $73.58) | $7.08 ($6.59 to $7.52) | $1.27 ($1.19 to $1.36) | $80.67 ($80.17 to $81.10) | $3.59 ($2.99 to $4.48) | $2.94 ($2.38 to $3.84) | 33 ms (30 ms to 36 ms) | 56 ms (53 ms to 61 ms) | gbrain-evals 46a975b4, uncapped grep, 40 turns | 2026-11-26 |
| baseline-none | $0 ($0 to $0) | $1.52 ($1.49 to $1.54) | $0.057 ($0.056 to $0.058) | $1.52 ($1.49 to $1.54) | $0.056 ($0.05 to $0.067) | $0.0095 (interval not defined) | not measured | not measured | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-full-context | $0 | doesn't fit | doesn't fit | doesn't fit | doesn't fit | doesn't fit | no write | no write | gbrain-evals 46a975b4, prompt caching | 2026-11-26 |
| ext-temporal-graph | not run: its pinned configuration calls a reranker and an ingest model its provider retired, and a compared system's settings are never changed |  |  |  |  |  |  |  | bundle lock 4ce9b216 |  |
| ext-graph-pipeline | not run: left out of this experiment's scope; its published limit was measured at BEAM-10M scale, so a run at this size is follow-up work |  |  |  |  |  |  |  | bundle lock 59af44d5 |  |
| ext-markdown-kb | not run: left out of this experiment's scope; its published limit was measured at BEAM-10M scale, so a run at this size is follow-up work |  |  |  |  |  |  |  | bundle lock e1a14a19 |  |
| ext-agent-runtime | not run: it has no passive write and search interface: its agent edits its own memory, so a per-write cost and a write-to-queryable time aren't defined the same way |  |  |  |  |  |  |  | bundle capabilities d55c28c9 |  |

**Facts that change: measured, preregistered.** The [BG1-C2 changing-facts confirmation](benchmarks/2026-12-06-bg1-c2-v060809-results.md)
gives `gbrain v0.60.809.0` (`2006bf8fa90e`, with opt-in fact extraction `GBRAIN_F6=1`) and two memory servers the same 40 newly minted, sealed, made-up chat
histories of about 200,000 tokens (slots `bg1-101` to `bg1-140`, disjoint from BG1 and BG1-C), in which facts are
updated, corrected, repeated after they went stale, contradicted or withdrawn. Each system hands four readers
(`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`) 8,000 tokens per question, and a cross-family judge
checked by a blind 3-family model panel, not people (kappa 0.9324 and 0.9497, 0% `cant_tell`), grades every answer.
gbrain is level with the memory-bank server on what is true now, within 3 points (+1.1 points, 95% interval -0.1 to
+2.4). gbrain is not behind the extract-first server on what is true now by 3 points or more (+1.7 points, 95% interval
+0.2 to +3.1). gbrain is level with the memory-bank server on questions about the past, within 3 points (-0.2 points,
95% interval -2.0 to +1.6). gbrain is not behind the extract-first server on questions about the past by 3 points or
more (+1.4 points, 95% interval -0.4 to +3.2). Across all four readers, gbrain's aggregate cost per correct answer is
lower than both servers (point ratios 0.971x vs memory-bank and 0.327x vs extract-first; Opus 95.22% at $0.0520/correct,
`particle-1` 92.24% at $0.0069/correct, `gpt-6.2-sol` 96.04% at $0.0197, `gemini-4-neon` 96.91% at $0.0431).

| gbrain v0.60.809.0, BG1-C2, minus | What is true now (1,594 common questions) | What was true or known at a date, and how it changed (959) |
|---|---|---|
| memory-bank server | +1.1 points (95% interval -0.1 to +2.4): level within 3 points | -0.2 (-2.0 to +1.6): level within 3 points |
| extract-first server | +1.7 (+0.2 to +3.1): not behind by 3 points or more | +1.4 (-0.4 to +3.2): not behind by 3 points or more |

On questions about the past, "level within 3 points" against the memory-bank server and "not behind by 3 points or
more" against the extract-first server replace BG1's and BG1-C's "behind" for gbrain v0.60.809.0. None of the four
development-world leads replicated on these sealed worlds. On past questions, gbrain reached 100.0% entity-scoped
exposure on `s6_as_of` and `s7_as_known` (+6.3 and +5.4 points ahead of both servers on `s7_as_known`), while
`s8_history` ("how did it change") had the largest observed deficit (-7.4 points vs memory-bank) alongside lower gold
exposure (88.8% vs 97.2% and 97.5%), making `s8_history` retrieval the main fix candidate. BG1-C's rows (gbrain
v0.60.753.0, BG1-C) and BG1's rows (gbrain v0.60.593.0, BG1) stay published below it.

The prior [changing-facts confirmation](benchmarks/2026-11-19-changing-facts-confirmation-results.md) (BG1-C) gave
gbrain v0.60.753.0 and the same two memory servers 40 sealed histories (slots `bg1-031` to `bg1-070`), read by three
readers (claude-opus-5-5, gpt-6.2-sol, particle-1): gbrain was behind the memory-bank server on questions about the
past (-4.5 points, 95% interval -6.5 to -2.6) and behind the extract-first server on questions about the past (-3.0
points, 95% interval -5.2 to -0.8).

| gbrain v0.60.753.0, BG1-C, minus | What is true now (1,600 questions) | What was true or known at a date, and how it changed (960) |
|---|---|---|
| memory-bank server | **+1.2 points (95% interval +0.2 to +2.2): ahead** | **-4.5 (-6.5 to -2.6): behind** |
| extract-first server | +0.6 (-0.8 to +2.0): level within 3 points | **-3.0 (-5.2 to -0.8): behind** |

Most of the loss on the past is in "how did it change" questions, where the values the answer needs reached the reader
in 85% of gbrain's contexts against 97% and 98% for the two servers; these go to gbrain's maintainers as named failures.
The lead gbrain showed on development worlds did not carry over to these sealed worlds.

People checked these judges on 180 answers from BG1's public development worlds, which use the same instrument and
the same two judges: kappa 0.755 and 0.761 against people's labels (95% intervals about 0.54 to 0.97). The judges were
stricter than people on withdrawn facts, failing replies such as "I don't know where it is; that report was false"
that people passed, and they did so about equally for every system. 180 answers can't rule out a difference between
systems small enough to matter here, so this check can't rule out that judge error changes the current-facts results
against the extract-first server, in this table and in BG1's below ([human labels](benchmarks/2026-11-29-human-labelled-judge-check.md)).

The earlier [changing-facts battleground](benchmarks/2026-11-15-changing-facts-battleground-results.md) (BG1) gave
gbrain `27f8b9d6` (its `stable` tag, v0.60.593.0), three other memory systems and plain hybrid search the same 30 sealed,
made-up chat histories of about 200,000 tokens, in which facts are updated, corrected, repeated after they went stale,
contradicted or withdrawn, read by claude-opus-5-5, gpt-6.1-sol and particle-1. Its rows stay published with the build
they measured; they come from different worlds, so they are not a paired comparison with BG1-C's.

| gbrain v0.60.593.0, BG1, minus | What is true now (1,200 questions) | What was true or known at a date, and how it changed (720) |
|---|---|---|
| memory-bank server | -0.4 points (95% interval -2.4 to +1.5): no measurable difference | **-10.3 (-13.0 to -7.7): behind** |
| extract-first server | -1.8 (-3.9 to +0.3): no measurable difference | **-8.1 (-10.8 to -5.3): behind** |
| temporal-graph library | **+20.9 (+17.7 to +24.1): ahead** | +5.4 (+2.4 to +8.4): ahead |
| hybrid search, no fact layer | **+73.7 (+70.0 to +77.4): ahead** | not part of the design control |

At v0.60.593.0, gbrain's fact layer was what beat plain search, and it held level with the memory-bank and
extract-first servers on current values. It lost questions about the past and withdrawn facts. gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

**Facts that change, against a grep agent: public development worlds, descriptive.** The
[weekly held-out line's pilots](benchmarks/2026-11-23-weekly-outcome-line.md) gave a grep agent (ripgrep and read
tools over the raw chats, up to 40 turns) made-up changing-facts histories whose questions name their subject. With
claude-opus-5-5 it answered 190 of 192 on three 200,000-token worlds and 192 of 192 on three 1,000,000-token worlds. On
one world at each length, gbrain (v0.60.768.0 and v0.60.769.0) and the extract-first server scored 63 of 64 against the
grep agent's 63 and 64, and the memory-bank server 59 and 62. When the questions describe their subject instead, the grep agent
still scored 151 of 158 where the chats use nicknames, roles or full names; gbrain was not run on those questions.
Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1.
The judges here were never checked. gbrain is Garry
Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

**Finding all the evidence: gbrain leads every system we can score strictly.** A question counts only if every
required session is in the top five. gbrain was refreshed on 2026-12-05 at `v0.60.806.0` (`754180980e9f`,
[results](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md); earlier `109b992` recount in
[recount](benchmarks/2026-10-04-longmemeval-opaque-followups.md)); the other rows and their sources are in
[comparisons](comparison-systems.md#longmemeval-the-evidence-we-have).

| System | Every needed session in the top five (LongMemEval, strict) | Source |
|---|---|---|
| **gbrain `v0.60.806.0`**, `balanced` with Voyage `rerank-3-lite` | **94.89% (446/470)** | our 2026-12-05 run, opaque session ids (prior `109b992`: 95.96%, 451/470) |
| gbrain `109b992`, same without the reranker | 92.34% (434/470) | our 2026-10-04 run, opaque session ids |
| A verbatim-session memory system, hybrid search + LLM rerank | 90.0% (423/470) | our strict recount of its saved rankings |
| Plain Postgres full-text + pgvector RRF (`plain-pg-hybrid`) | 88.09% (414/470) | our paired baseline, same embeddings |
| A token-native retrieval system + embedding fusion | 87.45% (411/470) | self-reported, its own harness |
| The same verbatim-session system, raw vector search | 85.7% (403/470) | our strict recount of its saved rankings |

Many headline LongMemEval "R@5" scores of 95% to 100% count a question as found when any one required session
appears; on that looser metric `gbrain v0.60.806.0` finds at least one for **469 of 470 (99.79%)** (and 3 of the 470
questions require 6 gold sessions, so the achievable top-5 ceiling is 467/470, on which `gbrain` scores 446/467 = 95.50%).
Limits: the configuration was chosen on these 470 questions, and embedders and chunking differ across external systems,
so this compares pipelines, not components.

**Answer accuracy: close to the published systems that use the same reader.** With `gpt-5.4` as the reader, gbrain's
retrieval at `109b992` answers 89.4% ([opaque-id
follow-ups](benchmarks/2026-10-04-longmemeval-opaque-followups.md)); a temporal knowledge-graph service publishes
90.2% and a database-backed memory system 84.97% with the same reader model. Judges, prompts and retrieval budgets
differ, so this is context, not a ranking. Published results across systems range from 81.6% to 96.1%
([sources](comparison-systems.md#longmemeval-the-evidence-we-have)).

**On a memory server's own open LongMemEval harness: behind with its reader, level with README's figure with a
frontier reader.** Run through that server's open harness unchanged (its dataset loader, one-shot answer prompt, judge
prompts and metric), the five conversations gbrain v0.60.752.0 picks give the harness's gpt-4o reader 79.2%
task-averaged (95% interval 75.5% to 83.0%), behind the server's published 86.14% with the same reader and judge;
gpt-4o reaches only 88.0% even with exactly the right conversations
([results](benchmarks/2026-11-20-longmemeval-redis-harness.md)). Opus 5.5 reading the same conversations answers
469 of 500 (93.8%, interval 91.3% to 95.6%) under the harness's gpt-4o judge, level with the earlier November 2026 93.6% Opus figure (the refreshed `v0.60.806.0` Opus figure above is 94.0%). Pasting the
whole history instead gave Opus, GPT-6.2 Sol and particle-1 2.2 to 2.8 more points, which is no measurable difference
after the plan's correction for 11 tests, at about 7.7 times the reader input (167,280 against 21,691 tokens per
question for Opus), and it cost gpt-4o 18.2 points. Forcing autocut on, which gbrain ships off, cost Opus 12.8 points
(8.8 to 17.2, from a test stopped at its interim look).

**A memory-bank server on sealed BEAM: gbrain ahead by 2.6 points, cheaper only at low read volume.** In a matched,
preregistered test with the same reader, judge and context budget on sealed BEAM conversations (1,080 questions at 100k,
500k and 1M tokens), gbrain's pages plus extracted facts answered 67.0% against 64.4% for a memory-bank server with
background extraction and reflection (+2.64 points, one-sided 95% bounds +0.90 and +4.41). Its cost per correct answer
was 0.63 of the server's at 20 reads per stored conversation and level at 200. The server keeps an edge on event
ordering and temporal reasoning, and on LongMemEval-S (84.5% against 80.3% for gbrain's pages alone). gbrain ran the
build frozen for the test, `d7467d1cf`, whose retrieval was [checked
equivalent](benchmarks/2026-10-09-memory-proof-wave-sealed-results.md#equivalence-of-the-shipped-build) at
`d7d7686de`; both are in the pin's history. [Sealed
results](benchmarks/2026-10-09-memory-proof-wave-sealed-results.md).

**Memory over long conversations: ahead of a memory-bank server on BEAM, behind its earlier answers on LongMemEval-S.**
On 72 BEAM conversations (1,440 questions), gbrain's facts-plus-pages setup, ranked by the question (`71b6d85`) scores
70.5 against 66.5 for a memory-bank server with background extraction, both at 8,000 tokens of context and judged
jointly and blind. The gap is +4.0 points, with a lower bound of +2.6. gbrain costs 0.75 times as much per correct
answer at 20 reads per stored conversation. On LongMemEval-S, gbrain trails that server's earlier answers by 3.25
points, but those answers were scored on more context than the budget (95th percentile 9,373 tokens), so the row decides
nothing. [Wave 2 results](benchmarks/2026-10-13-memory-proof-wave-2-results.md).

**Returning only what matters: gbrain's tight mode is more precise than every memory product in the
PrecisionMemBench table except the benchmark author's own belief store.** At `2efaaf8f` its mean precision is 0.586
([refresh](benchmarks/2026-09-09-retrieval-refresh.md)), against 0.22, 0.09 and 0.06 for three hosted memory
products listed upstream; the author's belief store scores 1.00
([table](comparison-systems.md#precisionmembench-returning-fewer-distractions)). Upstream rows may use different
denominators and machines.

**Concept search: level with a vector store, when both are reranked.** gbrain 130 of 181 at `d44296c`, vectors with
the same reranker 128 ([matched comparison](benchmarks/2026-10-02-concept-vector-rerank.md)).


## Detailed known limits

- On the December 5 six-row `v0.60.806.0` refresh, three model- or harness-specific limits stand out plainly: (1) on
  Live Recall Phase 2, `gpt-6.2-sol` did not beat `grep`+`read` (67.3% vs 74.5%, −7.1 pp, `p = 0.1447`, no measurable
  difference, seeing the gold page on 89.8% of `gbrain` tasks yet answering confidently wrong on 27.6%), `gemini-4-neon`
  was also not measurably separated from `grep`+`read` (80.6% vs 75.5%, +5.1 pp, `p = 0.2668`; judged strictly
  cross-family by `gpt-6.2-astra`, with Google seated as one of the three non-judge families on Astra's shared panel),
  and shipped fail-open keyword search
  timeouts fired during both runs ([Live recall v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md));
  (2) on Memory Trust (Cat 37), all 26 residual `gbrain` compromises across the three judge-gated models were plausible
  factual lies (14 of 26 from meeting transcripts), and `gpt-6.2-sol`'s judged rates stay held out of headline tables
  under the frozen `>=100` single-reader judged-item gate ([Memory trust v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md));
  and (3) on LoCoMo10 window-sized chats, the December 5 `v0.60.806.0` run (whose pre-fix adapter dropped
  `SearchResult.title` and `effective_date` before packing, `0/2,115` dated chunks) trailed whole-conversation paste by
  15.0 to 18.0 pp (-15.9 pp across four readers, -16.0 pp on the three readers carried forward), with 66.7% to 76.7% of
  that gap occurring on temporal questions (15.6% to 28.1% temporal answer accuracy; observational rather than causal,
  [superseded LoCoMo10 v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)). In the separate
  December 10 `v0.60.829.0` `--date-repack` refresh (which also updates the gbrain build and standardizes on
  `gpt-6.2-astra` judging with no same-build date-off arm), temporal answer accuracy reached 93.8% vs 91.7% paste and
  overall accuracy stood 2.5 pp behind paste pooled (83.0% vs 85.5%, 95% CI -6.3 to +0.9, `p = 0.3125`), leaving a
  residual `multi-hop` accuracy deficit (-14.6 pp; ranked `recall_all@10` is 65.6%) and a 1.73x cached-paste cost
  advantage on Anthropic Opus 5.5 ([LoCoMo10 v0.60.829.0](benchmarks/2026-12-09-locomo10-date-repack-v060829.md)).
  In the December 11 `v0.60.835.0` Step A and 12k refresh (again with no date-off control arm), `gbrain_12k` closed
  the `multi-hop` accuracy deficit vs paste (81.3% vs 78.1% pooled; 0.0 pp gap on Opus and Neon; +12.5 pp vs
  same-build 5k; +15.6 pp combined build+budget vs `v0.60.829.0` 5k on every model) and scored 83.5% vs 83.0% paste
  pooled (+0.5 pp, `p = 0.809`), while `gbrain_5k` (82.5% pooled) improved multi-hop ranked `recall_all@10` to 71.9%
  yet still trailed paste on `multi-hop` by -9.4 pp (with 3 questions flipping 0/3 to 3/3 as 12k packing expands from
  10-11 to 20-21 hits); cached paste remained cheaper on Opus (1.68x vs 5k, 3.04x vs 12k) and
  `particle-1` (1.03x / 1.57x), while gbrain stayed cheaper on Neon at both budgets
  ([LoCoMo10 v0.60.835.0](benchmarks/2026-12-11-locomo10-step-a-v060835.md)).

- On shipping defaults, except that the agent saw every tool in the `starter` set
  ([setup](#which-gbrain-tools-the-agent-saw)), gbrain trailed plain files on hard company questions whose sources disagree: 66 against 79 of
  80 right at v0.60.742.0 (-16.25 points), as at earlier builds, `09d21554d` included (-11.25 on the same tasks)
  ([hard company questions, newest build](benchmarks/2026-11-19-cat40-hard-newest.md);
  [old-build control](benchmarks/2026-11-19-cat40-hard-old-build-control.md)). Since v0.60.778.0,
  `search.long_page_unit=section` is on by default for non-conversation pages of 20,000 rendered characters or more
  (`search.long_page_min_chars`), which helps where deciding documents are that long, though shipping defaults at the
  [pinned build](gbrain-under-test.md) are unmeasured and shorter governing documents (the largest H4 governing document in the
  sealed worlds held about 9,600 characters) still get no section delivery. Turning section delivery on wins most of a gap like it back on other worlds
  where the deciding documents are long: on six unseen worlds at v0.60.775.0, Opus 5.5 answers 9.58 points more of these
  questions (+5.0 to +14.58) with no harm on other questions, and its gap to files is +0.42 (-4.17 to +5.42), so that
  run can't tell level from behind. GPT-6.2 Sol stays behind files even with section delivery on (-4.58, -8.75 to -0.83)
  ([section delivery confirmation](benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).
- A timeline read on a 1,000-page brain took about 0.075 ms at `77cf8e111` against 0.045 ms before gbrain's Foundations
  1 release (0.075 and 0.078 ms on the two hosts measured). It has not been measured at the pin. This and the next three
  items are open entries in the [bug ledger](benchmarks/2026-10-01-wave-bugs.md).
- Open loops (commitments gbrain tracks from your email) cover Gmail only, and a commitment fulfilled by reply does not
  close. gbrain's open-loops guide at `6ce7195b4` (v0.60.733.0) still describes Gmail threads only and calls fulfilment
  by reply future work. At that build a forwarded FYI whose forwarded part asks a question also opens a loop, against
  the guide's own rule (3 of 3 such threads), so open-loop precision fell to 53 of 56 from 53 of 53, since gbrain #9246
  ([keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md#what-got-worse-and-where)).
- There is no scanner for contradictions across a whole brain. At `6ce7195b4` (v0.60.733.0), the contradiction probe
  behind `find_contradictions` still judges pairs drawn from the top results of the queries it is given.
- Associative recall, which gbrain does not claim: `volunteer_context` delivered the needed page on 0 of 240 indirect
  probes at `3a284ae`.
- Several retrieval settings were chosen on the same LongMemEval questions they are scored on; held-out confirmation
  exists for evidence delivery, not yet for the retrieval configuration.
- On the synthetic duplicate-people stress worlds at `e463caf11` (v0.60.793.0), `gbrain dedupe auto --apply` resolved
  all v0.60.791.0 C2, C7, and `--db-only` disk-mutation defects (40 of 40 C2 links, 20 of 20 C7 collapses, 0 of 488
  false merges, 0 of 2,106 disk mutations on both seeds; company `dedupe reconcile` stayed at 17 of 17 links and 0 of
  172 false merges). Recall remains conservative (60 of 312 = 19.2% on people, 17 of 124 = 13.7% on companies) because
  `scanPeople` skips exact cross-source copies and `C1` stays review-only. On real brains, brand-style organization
  GitHub logins without a recognized role prefix (such as `exampleco`) shared by same-source namesakes still classify
  as `C7` (`shared github`), and `dedupe --preview` `auto-link` still flags 36 of 488 false person merges in preview,
  so inspect `gbrain dedupe auto` before running `--apply` ([v0.60.793.0 auto --apply](benchmarks/2026-12-01-dedupe-auto-apply-v060793.md);
  [prior v0.60.791.0 measurement](benchmarks/2026-12-01-dedupe-auto-apply-v060791.md)).
- The archived October 2026 scoreboard measured gbrain `f05943e6` (v0.60.138.0). Its two BEAM-10M gbrain rows, the
  8,000-token row and the single-shot `query {}` retrieval (`whole`) row, were measured again at v0.60.748.0 on
  2026-11-20 and appear in the first table and current cross-system summary; its other gbrain rows and the other
  systems' October BEAM rows are still at their October 2026 builds (except `ext-temporal-graph`'s 48.7% on 10
  conversations in the November 3 F6 rerun).
- No sealed set here is big enough to rank gbrain among the memory servers. The October 2026 scoreboard's preregistered
  power check on BEAM-10M detects only differences of about 13.6 points between systems. On BEAM-1M sealed at 8,000 tokens, the newer rerun's 24 conversations put gbrain `0ccf2bdd` 2.0 points
  above the memory-bank server (95% interval -1.4 to +5.4) and 3.5 points above the extract-first server (+0.4 to +6.5)
  under frontier judges, and 1.3 points (-0.9 to +3.7) and 4.8 points (+2.6 to +7.1) above them under BEAM's judge,
  gpt-4.1-mini ([judge-robustness results](benchmarks/2026-11-05-gst-1365-judge-robustness.md)). The rerun
  preregistered these comparisons as descriptive, and gbrain's settings were chosen on this same set, so they describe
  the systems at `0ccf2bdd` and support no claim that gbrain is no worse than either server. A new sealed set built to
  rank them stopped at its first stage on November 4, 2026, because the full design cost more than we allot to one eval,
  and a version that fit would detect only about 6.5 to 7.7 points
  ([stage 0 finding](benchmarks/2026-11-04-rs1-stage0.md)). Its narrowed version has since tested the weaker claim
  on 20 new conversations ([results](benchmarks/2026-11-08-rs1-narrow-results.md)): gbrain v0.60.740.0 is at most
  3.5 points behind each of those two servers, ahead of the extract-first server and not ahead of the memory-bank server.
  Its 3.5-point margin is wider than the spread among the top external servers, so it does not rank gbrain among them.
- Between about a quarter and a half of the BEAM questions behind our results have a reference answer that the turns
  they cite don't support, and the share rises with length. For 27.5% of the cited questions behind our BEAM results at
  100,000 tokens, 31.3% at 500,000, 33.5% at 1 million and 52.2% at 10 million (1,521 in all), at least one of two
  validator models finds the reference answer unsupported by the turns the question cites, or no cited turn exists;
  abstention questions cite nothing and weren't checked. Rescored on only the questions both validators pass, with each
  result's published judge, no published verdict changes. The BEAM-10M gap to the file agent holds at about 7.5 points
  with a wider interval: -7.5 (95% interval -19.5 to +4.2) on 86 questions, against -8.7 (-16.4 to -1.4) on 198. Paired
  gaps move less than absolute scores but get noisier: the head-to-head's headline BEAM-10M scores rise 8.5 to 11.5
  points for most memory systems, while its gaps move a median of 2.8 points and their intervals get a median of 1.4
  times wider. Some descriptive comparisons move both ways. Seven of gbrain's descriptive gains no longer exclude zero:
  against the verbatim-session system and hybrid search on BEAM-10M at 8,000 tokens, those two and the temporal-graph
  library on its 2,000-token sweep subset, and in the newer rerun the memory-bank server on BEAM-10M and the
  knowledge-graph pipeline on BEAM-1M sealed. A new descriptive loss appears on BEAM-100K sealed, to the knowledge-graph
  pipeline at 8,000 tokens (-5.3, -9.7 to -0.8). The two BEAM losses listed in the archived October 2026 scoreboard no longer exclude zero,
  and three gains newly exclude it, two of them only in the strictest view, which also leaves out abstention questions.
  The memory proof wave's sealed run and wave 2's 100,000- and 1-million-token strata can't be rescored, the rerun's D8
  set isn't rescored, and the frontier-judge results aren't covered ([item-support
  findings](benchmarks/2026-11-10-beam-item-support.md)).
- Nothing here measures whether a skill optimizer improves gbrain's shipped skills. On a task set built to leave room,
  Claude Opus 5.5 with no skill already answers 36 of 36 `query` and 35 of 36 `briefing` tasks in its sealed test set,
  so the SkillOpt optimizer benchmark is retired. Garry Tan also decided to deprecate gbrain's iterative SkillOpt loop
  and remove it on or after December 3, 2026; gbrain#8525, open as of November 3, adds the notice after the pinned
  commit ([retirement finding](benchmarks/2026-11-03-skillopt-retired.md)).
- On the eight cells of the newer rerun that were judged twice, BEAM's own judge, gpt-4.1-mini, does not reliably
  compare answer models. It scores particle-1 0.9 to 8.0 points above Opus 5.5, and GPT-6.1 Sol, judging the same
  answers on the same rubric, scores it 4.9 to 8.0 points below, with every interval below zero. So the reader gaps on
  those cells depend on the judge, and this test checked neither judge against human grades ([particle-1 F6 add-on
  finding](findings/2026-11-04-particle-1-f6-addon.md)).


## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

[Disclosures](disclosures.md) lists every relationship and where each line goes.

## Changelog

### 2026-12-24: The November date-filter row

Added the row that the root README showed before the [run on the shipped build](benchmarks/2026-12-23-date-filter-rule.md).

### 2026-12-24: The first planted-claims run on the newest models

Added the row that the root README showed before the run on a default install, and that run and the one with five tools from
gbrain's full list to [the tools each agent saw](#which-gbrain-tools-the-agent-saw).

### 2026-12-24: Name the reranker, fact extraction and private pages

Added [the other settings](#other-settings-behind-these-results) and a pointer to them beside the results they affect. The
permissions row now says that it tested private pages. No number changed.

### 2026-12-24: Name the gbrain tools each agent saw

Added [the tools each agent saw](#which-gbrain-tools-the-agent-saw), and a pointer to it beside every result it covers. No
number changed.

### 2026-12-23: Settings of the December 5 planted-claims run

Both planted-claims rows now say that two trust settings were stricter than what gbrain ships, and that gbrain searched
by keyword only. Both proactive-loading rows say that their savings were measured with keyword search only.

### 2026-12-23: Proactive loading in OpenClaw

Added the newest-model proactive-loading row from the root README. The context engine it tested doesn't run on a normal
install.

### 2026-12-23: Archive the December 1 standing-question row

The root README now shows the [rerun on the newest models](benchmarks/2026-12-23-newest-models-standing-questions.md).

### 2026-12-23: Archive the December 10 proactive-loading row

The root README now shows the [rerun on the newest models](benchmarks/2026-12-23-newest-models-proactive.md).

### 2026-12-23: Archive the December 5 planted-claims row

The root README now shows the [rerun on the newest models](benchmarks/2026-12-23-newest-models-memory-trust.md).

### 2026-12-23: Add retired benchmarks

Moved the LoCoMo10 and business SQL rows here from the root README's results table.

### 2026-12-11: Update Row 6 (LoCoMo10) to v0.60.835.0 Step A and 12k balanced budget and archive v0.60.829.0 row

Replaced the active Row 6 LoCoMo10 entry with the counted 3-arm `v0.60.835.0` Step A and 12k balanced-budget results
([report](benchmarks/2026-12-11-locomo10-step-a-v060835.md)), archived the prior `v0.60.829.0` row beside superseded
`v0.60.806.0`, and updated footnote 22 and the detailed known-limits note.

### 2026-12-10: Update Row 6 (LoCoMo10) to v0.60.829.0 `--date-repack` and archive superseded v0.60.806.0 row

Replaced the active Row 6 LoCoMo10 entry with the counted `v0.60.829.0` `--date-repack` results
([report](benchmarks/2026-12-09-locomo10-date-repack-v060829.md)), archived the superseded `v0.60.806.0` row with a
plain one-line note on the earlier adapter date drop, and updated footnote 22 and the detailed known-limits note.

### 2026-12-09: Created from root README.md archival split

Moved `Full results by benchmark`, `How gbrain compares` (full cross-system tables and detailed narratives), and extended `Known limits` verbatim from root [README.md](../README.md) with links rebased for `docs/`. No benchmark numbers, commits, or verdicts changed.
