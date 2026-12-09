/**
 * Contract derived from gbrain PR #11165 (squash 661316f12f4ef88586c8ef2cf0cee21040ed2ad4, parent 3752997fb9), cited at gbrain master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9:
 *
 * - Automatic fact extraction (the unmanaged backstop, `runFactsBackstop`) used to drop a new fact as a duplicate when
 *   its embedding sat at or above the model's calibrated supersession threshold of an existing fact on the same entity,
 *   whatever the two sentences said. Now the candidates are walked best-first and each cosine match must pass a
 *   zero-database discriminator guard before it may drop the new fact (src/core/facts/backstop.ts:803-836,
 *   matchBackstopCosineCandidate; called at src/core/facts/backstop.ts:974).
 * - The guard (`evaluateDedupVeto`, src/core/facts/idf-veto.ts:567) vetoes a match when the two claims differ in a
 *   mid-sentence proper name (reason proper_noun: "moved to Lisbon" vs "moved to Porto"), a version (structural:
 *   v7.1 vs v6.1), a case-sensitive file path (structural: src/App/Config.ts vs src/app/config.ts) or a signed number
 *   (symbol: "-5 C" vs "5 C"). A vetoed fact is inserted as its own fact and counted: the backstop result carries
 *   `dedup_vetoed: 1`, `inserted: 1`, `duplicate: 0` (test/facts/idf-veto-integration.test.ts:125-146, the six-pair loop).
 * - A true paraphrase at the same cosine still merges: `acme ships weekly` then `acme releases every week` gives
 *   inserted 0, duplicate 1, no `dedup_vetoed` (test/facts/idf-veto-integration.test.ts:147-151).
 * - The guard is the only thing keeping the pair apart: `facts.dedup_veto = off` restores the old drop for the same
 *   pair and reports no veto count (src/core/facts/idf-veto.ts:130-138, parseDedupVetoMode and readDedupVetoMode,
 *   default on; test/facts/idf-veto-integration.test.ts:160-166).
 * - The same decision is made by `decideSingleFact` (src/core/facts/single-prepare.ts:161) for the managed write path and by
 *   `cosineVerdict` (src/core/facts/capture-dedup.ts:119) for capture lanes; this check drives the backstop, the
 *   write path the PR's own integration test drives, with unit vectors written by a stubbed embedding transport.
 * - No model call is made: an empty GBRAIN_HOME and the scratch brain's `embedding_disabled=false` let the stubbed vectors through
 *   (a keyless brain opts out of embedding, which would otherwise stop them too; src/core/embedding-disabled.ts:45-50) and the gateway's chat and embedding transports are replaced by in-process stubs (the PR's own
 *   test seam, `__setChatTransportForTests` and `__setEmbedTransportForTests`), so every fact gets a fixed vector and the
 *   network guard stays at 0. The gateway is put back to its keyless configuration afterwards.
 * - Rust: the backstop reads and writes facts through executeRaw, which the Rust engine refuses as raw_sql
 *   (src/core/rust-engine/members.ts:31-32), so the check records engine_not_supported_by_runner there.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { expectThat, step, type ContractCheck } from '../fix-contract-checks.ts';

const DIMS = 1024;
const MODEL = 'voyage:voyage-4';
const ENTITY = 'companies/acme-example';
const BODY = 'Synthetic meeting note longer than eighty characters to pass backstop eligibility checks. '.repeat(2);

/** A vector at cosine `cos` to the unit vector on `axis`, in the plane of `axis` and `axis + 1`. */
function unitVec(cos: number, axis: number): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[axis] = cos;
  v[axis + 1] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}

interface GatewayModule {
  configureGateway(c: Record<string, unknown>): void;
  resetGateway(): void;
  __setChatTransportForTests(fn: ((...a: unknown[]) => Promise<unknown>) | null): void;
  __setEmbedTransportForTests(fn: ((a: { values: string[] }) => Promise<{ embeddings: number[][] }>) | null): void;
}
interface BackstopResult { mode: string; inserted: number; duplicate: number; fact_ids: number[]; dedup_vetoed?: number }
interface BackstopModule {
  runFactsBackstop(page: Record<string, unknown>, ctx: Record<string, unknown>): Promise<BackstopResult>;
}

/** Pairs that differ in one thing the guard must see, each worded the way the PR's own test words it. */
const PAIRS: Array<{ kind: 'name' | 'version' | 'path' | 'sign'; first: string; second: string; what: string }> = [
  { kind: 'name', first: 'The office moved to Lisbon', second: 'The office moved to Porto', what: 'Lisbon vs Porto' },
  { kind: 'version', first: 'Runtime uses v7.1', second: 'Runtime uses v6.1', what: 'v7.1 vs v6.1' },
  { kind: 'path', first: 'Build reads src/App/Config.ts at boot', second: 'Build loads src/app/config.ts at boot', what: 'src/App/Config.ts vs src/app/config.ts' },
  { kind: 'sign', first: 'Temp dropped to -5 C', second: 'Temp reached 5 C', what: '-5 C vs 5 C' },
];

export const distinctFactsDedupCheck: ContractCheck = {
  id: 'distinct-facts-dedup',
  title: 'Near-duplicate facts that differ in a name, version, file path or sign are kept apart, and a true paraphrase still merges',
  pr: 11165,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [gateway, backstop] = await Promise.all([
      ctx.load<GatewayModule>('src/core/ai/gateway.ts'),
      ctx.load<BackstopModule>('src/core/facts/backstop.ts'),
    ]);

    const stub = (fact: string, vec: number[]) => {
      gateway.__setChatTransportForTests(async () => ({
        text: JSON.stringify({ facts: [{ fact, kind: 'fact', entity: ENTITY, confidence: 1, notability: 'high' }] }),
        blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'test:stub', providerId: 'test',
      }));
      gateway.__setEmbedTransportForTests(async ({ values }) => ({ embeddings: values.map(() => vec) }));
    };
    /** One extraction of `fact` from its own page, as a sync would run it, with the stubbed vector. */
    const extract = async (slug: string, fact: string, vec: number[]): Promise<BackstopResult> => {
      stub(fact, vec);
      const res = await backstop.runFactsBackstop({ slug, type: 'meeting', compiled_truth: BODY, frontmatter: {} }, {
        engine: engine as BrainEngine, sourceId: 'default', sessionId: `sync:${slug}`, source: 'sync:import', mode: 'inline', visibility: 'world',
      });
      if (res.mode !== 'inline') throw new Error(`expected an inline backstop result, got ${res.mode}`);
      return res;
    };
    const tally = (r: BackstopResult) => `inserted ${r.inserted}, duplicate ${r.duplicate}, dedup_vetoed ${r.dedup_vetoed ?? 'none'}`;
    const factCount = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE entity_slug = $1 AND expired_at IS NULL", [ENTITY]))[0]!.n);
    const clear = async () => { await engine.executeRaw('DELETE FROM facts'); };
    /** Write `first` (cosine 1) then `second` (cosine 0.96 to it): the pair a cosine-only dedup would merge. */
    let axis = 0;
    const pair = async (tag: string, first: string, second: string) => {
      await clear();
      const at = axis; axis += 2;
      const a = await extract(`meetings/${tag}-1`, first, unitVec(1, at));
      const b = await extract(`meetings/${tag}-2`, second, unitVec(0.96, at));
      return { a, b };
    };

    // The machine's own ~/.gbrain/config.json may say embedding_disabled, which would stop the stubbed vectors too.
    const home = mkdtempSync(join(tmpdir(), 'fixc-distinct-facts-'));
    const savedHome = process.env.GBRAIN_HOME;
    process.env.GBRAIN_HOME = home;
    try {
      const ready = await step(kind, record, 'set up: stubbed vectors, a calibrated 0.95 threshold and the entity page', async () => {
        gateway.configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { VOYAGE_API_KEY: 'stub-key-never-sent' } });
        // The scratch brain opts out of embedding (embedding_disabled), which also stops the stubbed vectors; lift it for this check.
        await engine.setConfig('embedding_disabled', 'false');
        await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 }));
        await engine.executeRaw("DELETE FROM config WHERE key = 'facts.dedup_veto'");
        await engine.putPage(ENTITY, { type: 'company' as never, title: 'Acme Example', compiled_truth: 'Acme Example builds harbor tools.', timeline: '', frontmatter: {} } as never);
        const first = await extract('meetings/setup-1', 'Acme Example ships harbor tools', unitVec(1, 60));
        expectThat(first.inserted === 1 && first.duplicate === 0, `the first extraction did not insert one fact (${tally(first)})`);
      });
      if (ready.status !== 'pass') return;

      // Control: the positive path works on this brain, so a "kept apart" result below cannot come from a dead dedup.
      const control = await step(kind, record, 'control: a true paraphrase at cosine 0.96 still merges into the earlier fact', async () => {
        await clear();
        const p1 = await extract('meetings/para-1', 'acme ships weekly', unitVec(1, 20));
        const p2 = await extract('meetings/para-2', 'acme releases every week', unitVec(0.96, 20));
        expectThat(p1.inserted === 1 && p1.duplicate === 0, `the first paraphrase did not insert (${tally(p1)})`);
        expectThat(p2.inserted === 0 && p2.duplicate === 1 && !p2.dedup_vetoed, `the paraphrase was not merged: ${tally(p2)}`);
        expectThat(p2.fact_ids.length === 1 && p2.fact_ids[0] === p1.fact_ids[0], `the paraphrase merged into ${JSON.stringify(p2.fact_ids)}, not the first fact ${JSON.stringify(p1.fact_ids)}`);
        expectThat(await factCount() === 1, 'the brain holds more than one fact after the merge');
        return { step: 'control: a true paraphrase at cosine 0.96 still merges into the earlier fact', status: 'pass', detail: `second extraction: ${tally(p2)}` };
      });
      if (control.status !== 'pass') return;

      for (const p of PAIRS) {
        await step(kind, record, `${p.kind}: facts differing only in ${p.what} are both kept`, async () => {
          const { a, b } = await pair(p.kind, p.first, p.second);
          expectThat(a.inserted === 1, `the first fact was not inserted (${tally(a)})`);
          expectThat(b.inserted === 1 && b.duplicate === 0 && b.dedup_vetoed === 1,
            `"${p.second}" was ${b.duplicate ? 'dropped as a duplicate of' : 'handled against'} "${p.first}" (${tally(b)}); expected inserted 1, duplicate 0, dedup_vetoed 1`);
          expectThat(await factCount() === 2, `the brain holds ${await factCount()} facts, not both`);
          return { step: `${p.kind}: facts differing only in ${p.what} are both kept`, status: 'pass', detail: tally(b) };
        });
      }

      await step(kind, record, 'switch: with facts.dedup_veto off the same sign pair merges again (the guard is what kept them apart)', async () => {
        await engine.setConfig('facts.dedup_veto', 'off');
        const { b } = await pair('off', PAIRS[3]!.first, PAIRS[3]!.second);
        expectThat(b.inserted === 0 && b.duplicate === 1 && !b.dedup_vetoed, `with the guard off the pair was not merged: ${tally(b)}`);
        await engine.executeRaw("DELETE FROM config WHERE key = 'facts.dedup_veto'");
        return { step: 'switch: with facts.dedup_veto off the same sign pair merges again (the guard is what kept them apart)', status: 'pass', detail: tally(b) };
      });
    } finally {
      if (savedHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
      await engine.setConfig('embedding_disabled', 'true').catch(() => {});
      gateway.__setChatTransportForTests(null);
      gateway.__setEmbedTransportForTests(null);
      gateway.resetGateway();
      gateway.configureGateway({ env: {} });
    }
  },
};
