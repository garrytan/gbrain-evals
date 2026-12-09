/**
 * Common-word auto-mentions and the prune repair: a page titled like a plain English word gets no auto-mention link from
 * ordinary prose, a real name still does, and `gbrain repair prune-noisy-mentions` removes only the old noisy links.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { expectThat, oneLine, step, type ContractCheck } from '../fix-contract-checks.ts';

/**
 * Contract derived from gbrain PR #11160 (squash 186545c4fe684488ce3d53af77260c33251f24d3, parent 8aef31a12b), cited at
 * gbrain master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9:
 *
 * - The mention gazetteer drops a page whose title is one common English word, a stopword, a pure number, a contraction
 *   or a two-character token, even when it is capitalized and the page exists; the drop reason is `common_word`
 *   (src/core/by-mention.ts:664-672 for titles, :746-754 for aliases; src/core/mentions/common-words.ts:345-358,
 *   isNoisySingleWordName; the word list is COMMON_ENGLISH_WORDS at src/core/mentions/common-words.ts:45, with `status`,
 *   `source` and `batch` at :206 and `better` at :90). These words are not in the older GENERIC_ENTITY_TOKENS list
 *   (src/core/entity-name-quality.ts:33-45), so before the fix a page titled "Status" collected a mention link from every
 *   page that used the word (test/by-mention-common-word-gate.test.ts:89-151, the noisy titles include Batch and Better).
 * - A multi-word name ("Widget Co", "Alice Example") and a distinctive single word are not affected, so the real-name
 *   mention link is still written (test/by-mention-common-word-gate.test.ts:105-111, the control entities and the
 *   expected mention list at :127-132).
 * - `runMentionPass` builds that gazetteer, so a plain mention pass over ordinary prose writes the real-name links and
 *   none to the common-word pages (src/core/mentions/pass.ts:716; test/by-mention-common-word-gate.test.ts:389-416).
 * - `gbrain repair prune-noisy-mentions` is a registered, explicit-only repair (src/core/repair/registry.ts:803;
 *   src/core/repair/core.ts:57; test/by-mention-common-word-gate.test.ts:240-244). It is a dry run unless --apply, and
 *   the dry run reports `candidate_edges` and `top_targets` and deletes nothing
 *   (src/core/repair/prune-noisy-mentions.ts:632; test/by-mention-common-word-gate.test.ts:295-311).
 * - It deletes only derived plain auto-mention edges (`link_type='mentions' AND link_source='mentions' AND
 *   (link_kind IS NULL OR link_kind='plain')`) that point to a page the gate now suppresses
 *   (src/core/repair/prune-noisy-mentions.ts:254-255, 391-392). It never touches an explicit markdown link, a wikilink, a
 *   manual add_link, an `mcp-remote-mention`, a typed_ner edge, or a mention link to a real name
 *   (test/by-mention-common-word-gate.test.ts:312-336; test/e2e/prune-noisy-mentions-postgres.test.ts).
 * - A second --apply finds nothing and deletes 0 (test/by-mention-common-word-gate.test.ts:337-341).
 * - The repair is run through the CLI entry runRepairCommand (src/commands/repair.ts, --batch-size at :274 and :402).
 * - Rust: the first step already needs write-journal reads (readLedgerSource, persistence_journal), which the Rust engine
 *   refuses with engine_capability_missing, and the mention pass and the repair also go through executeRaw, which it refuses
 *   as raw_sql (src/core/rust-engine/members.ts:32). The check records engine_not_supported_by_runner there.
 *
 * Before the fix the parent has no common-word gate, so the mention pass links every prose use of "status" to the
 * "Status" page (the first probe fails), and it has no `prune-noisy-mentions` repair kind (the repair probe fails).
 */
const NOISY: ReadonlyArray<{ slug: string; title: string; word: string }> = [
  { slug: 'companies/status', title: 'Status', word: 'status' },
  { slug: 'companies/source', title: 'Source', word: 'source' },
  { slug: 'companies/batch', title: 'Batch', word: 'batch' },
  { slug: 'companies/better', title: 'Better', word: 'better' },
];
const REAL = ['companies/widget-co', 'people/alice-example'] as const;
const NOISY_SLUGS = NOISY.map((n) => n.slug).sort();

const entityMd = (type: string, title: string) => ['---', `type: ${type}`, `title: ${title}`, '---', `# ${title}`, '', `Profile for ${title}.`].join('\n');
const noteMd = (title: string, body: string) => ['---', 'type: note', `title: ${title}`, '---', `# ${title}`, '', body].join('\n');

interface LinkRow { from_slug: string; to_slug: string; link_type: string; link_source: string | null; link_kind: string | null }

export const commonWordMentionsCheck: ContractCheck = {
  id: 'common-word-mentions',
  title: 'Common English words get no auto-mention link while a real name does, and the prune repair removes only the old noisy links',
  pr: 11160,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [importer, pass, repair] = await Promise.all([
      ctx.load<{ importFromContent(e: BrainEngine, slug: string, md: string, o: Record<string, unknown>): Promise<unknown> }>('src/core/import-file.ts'),
      ctx.load<{ runMentionPass(e: BrainEngine, o?: Record<string, unknown>): Promise<{ state: string; error?: string }> }>('src/core/mentions/pass.ts'),
      ctx.load<{ runRepairCommand(e: BrainEngine, args: string[]): Promise<unknown> }>('src/commands/repair.ts'),
    ]);
    const put = (slug: string, md: string) => importer.importFromContent(engine, slug, md, { noEmbed: true });
    const links = async (): Promise<LinkRow[]> => (await engine.executeRaw<LinkRow>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_source, l.link_kind
       FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id`))
      .sort((a, b) => `${a.to_slug}|${a.from_slug}|${a.link_source}`.localeCompare(`${b.to_slug}|${b.from_slug}|${b.link_source}`));
    const key = (r: LinkRow) => `${r.from_slug}>${r.to_slug} [${r.link_type}/${r.link_source}/${r.link_kind ?? 'plain'}]`;
    // A noisy edge is a plain derived auto-mention to a common-word page; a typed_ner mention edge is not one.
    const isNoisy = (r: LinkRow) => r.link_type === 'mentions' && r.link_source === 'mentions' && (r.link_kind ?? 'plain') === 'plain' && NOISY_SLUGS.includes(r.to_slug);
    const mentionsTo = (rows: LinkRow[], to: string) => rows.filter((r) => r.to_slug === to && r.link_source === 'mentions' && r.link_type === 'mentions');
    // The repair CLI keeps its own state under GBRAIN_HOME; a scratch dir keeps the run off the machine's real home.
    const home = mkdtempSync(join(tmpdir(), 'fixc-common-word-'));
    const runRepair = async (args: string[]): Promise<{ mode: string; results: Array<{ affected: number; applied: number; details: Record<string, unknown> & { top_targets?: Array<{ slug: string; edge_count: number }> } }> }> => {
      const before = process.env.GBRAIN_HOME;
      const lines: string[] = [];
      const log = console.log;
      process.env.GBRAIN_HOME = home;
      console.log = (...p: unknown[]) => { lines.push(p.map(String).join(' ')); };
      try {
        await repair.runRepairCommand(engine, args);
      } finally {
        console.log = log;
        if (before === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = before;
      }
      const text = lines.join('\n');
      try { return JSON.parse(text); } catch { throw new Error(`repair ${args.join(' ')} printed no JSON: ${oneLine(text)}`); }
    };

    try {
      const seeded = await step(kind, record, 'control: the entity pages and a prose note import, and the mention pass runs', async () => {
        for (const n of NOISY) await put(n.slug, entityMd('company', n.title));
        await put('companies/widget-co', entityMd('company', 'Widget Co'));
        await put('people/alice-example', entityMd('person', 'Alice Example'));
        await put('notes/weekly-status', noteMd('Weekly status', [
          'The status of the batch is better than the source we expected.',
          'Alice Example met Widget Co about the batch status today.',
        ].join('\n')));
        const out = await pass.runMentionPass(engine);
        expectThat(out.state === 'complete', `the mention pass ended ${out.state}${out.error ? `: ${oneLine(out.error)}` : ''}`);
      });
      if (seeded.status !== 'pass') return;

      const control = await step(kind, record, 'control: the prose note gets a mention link to each real name', async () => {
        const rows = await links();
        const got = REAL.map((slug) => `${slug}:${mentionsTo(rows, slug).filter((r) => r.from_slug === 'notes/weekly-status').length}`);
        expectThat(got.every((g) => g.endsWith(':1')), `the note's real-name mention links are ${got.join(', ')}, not one each`);
        return { step: 'control: the prose note gets a mention link to each real name', status: 'pass', detail: got.join(', ') };
      });
      if (control.status !== 'pass') return;

      await step(kind, record, 'a page titled with a common word (Status, Source, Batch, Better) gets no mention link from ordinary prose', async () => {
        const rows = await links();
        const bad = NOISY_SLUGS.filter((slug) => mentionsTo(rows, slug).length > 0).map((slug) => `${slug} (${mentionsTo(rows, slug).length})`);
        expectThat(bad.length === 0, `the mention pass linked prose to common-word pages: ${bad.join(', ')}`);
        return { step: 'a page titled with a common word (Status, Source, Batch, Better) gets no mention link from ordinary prose', status: 'pass', detail: `no mention link to ${NOISY_SLUGS.join(', ')}` };
      });

      const hasRepair = await step(kind, record, 'the prune-noisy-mentions repair is a registered repair kind', async () => {
        const core = await ctx.load<{ REPAIR_KINDS: readonly string[] }>('src/core/repair/core.ts');
        expectThat(core.REPAIR_KINDS.includes('prune-noisy-mentions'), 'this build has no prune-noisy-mentions repair kind, so it cannot clean the old noisy auto-mention links');
      });
      if (hasRepair.status !== 'pass') return;

      // Seed the old state: plain auto-mention edges to the common-word pages, the way a pre-fix brain holds them, and the
      // edges the repair must keep.
      const legacy: Array<[string, string]> = [['notes/legacy-1', 'companies/status'], ['notes/legacy-2', 'companies/status'], ['notes/legacy-3', 'companies/status'],
        ['notes/legacy-1', 'companies/source'], ['notes/legacy-2', 'companies/source'], ['notes/legacy-1', 'companies/batch']];
      const edge = (from_slug: string, to_slug: string, link_source: string, extra: Record<string, unknown> = {}) =>
        ({ from_slug, to_slug, link_type: 'mentions', link_source, context: 'seeded', from_source_id: 'default', to_source_id: 'default', ...extra });
      let keptBefore: string[] = [];
      const staged = await step(kind, record, 'control: old noisy links and the links to keep are seeded, and all of them are in the brain', async () => {
        for (let i = 1; i <= 3; i++) await put(`notes/legacy-${i}`, noteMd(`Legacy ${i}`, 'Plain note.'));
        await engine.addLinksBatch([
          ...legacy.map(([f, t]) => edge(f, t, 'mentions')),
          edge('notes/legacy-1', 'companies/widget-co', 'mentions'),
          edge('notes/legacy-2', 'people/alice-example', 'mentions'),
          edge('notes/legacy-2', 'companies/status', 'markdown'),
          edge('notes/legacy-3', 'companies/batch', 'manual'),
          edge('notes/legacy-3', 'companies/better', 'mentions', { link_type: 'works_at', link_kind: 'typed_ner' }),
          edge('notes/legacy-3', 'companies/source', 'mcp-remote-mention'),
          // Same link_type and link_source as the noisy edges, so only the repair's link_kind guard keeps it.
          edge('notes/legacy-2', 'companies/better', 'mentions', { link_kind: 'typed_ner' }),
        ] as never);
        const rows = await links();
        const noisy = rows.filter(isNoisy);
        const typed = rows.filter((r) => r.from_slug === 'notes/legacy-2' && r.to_slug === 'companies/better' && r.link_type === 'mentions' && r.link_source === 'mentions' && r.link_kind === 'typed_ner');
        expectThat(typed.length === 1, `the typed_ner mention edge to companies/better is in the brain ${typed.length} times, not once`);
        expectThat(noisy.length === legacy.length, `${noisy.length} noisy mention links are in the brain, not ${legacy.length}`);
        keptBefore = rows.filter((r) => !noisy.includes(r)).map(key).sort();
        expectThat(keptBefore.length >= 9, `only ${keptBefore.length} links to keep were seeded`);
      });
      if (staged.status !== 'pass') return;

      await step(kind, record, 'the dry run reports the noisy links and their top targets, and deletes nothing', async () => {
        const before = (await links()).map(key).sort();
        const out = await runRepair(['prune-noisy-mentions', '--batch-size', '2', '--json']);
        const r = out.results[0]!;
        const top = (r.details.top_targets ?? []).map((t) => `${t.slug}=${t.edge_count}`);
        expectThat(out.mode === 'dry_run', `the default run was ${out.mode}, not a dry run`);
        expectThat(r.details.candidate_edges === legacy.length, `the dry run found ${r.details.candidate_edges} candidate edges, not ${legacy.length}`);
        expectThat(JSON.stringify(top) === JSON.stringify(['companies/status=3', 'companies/source=2', 'companies/batch=1']), `top targets are ${top.join(', ')}`);
        expectThat(JSON.stringify((await links()).map(key).sort()) === JSON.stringify(before), 'the dry run changed the links');
        return { step: 'the dry run reports the noisy links and their top targets, and deletes nothing', status: 'pass', detail: `candidate_edges ${r.details.candidate_edges}, top ${top.join(', ')}` };
      });

      await step(kind, record, '--apply removes exactly the six noisy links and keeps real-name, explicit, manual, remote and typed links, including a typed_ner mention edge', async () => {
        const out = await runRepair(['prune-noisy-mentions', '--batch-size', '2', '--apply', '--json']);
        const r = out.results[0]!;
        const rows = await links();
        const left = rows.filter(isNoisy).map(key);
        expectThat(r.details.deleted_edges === legacy.length, `the repair deleted ${r.details.deleted_edges} edges, not ${legacy.length}`);
        expectThat(left.length === 0, `noisy links still in the brain: ${left.join('; ')}`);
        const kept = rows.map(key).sort();
        expectThat(JSON.stringify(kept) === JSON.stringify(keptBefore), `the kept links changed: before ${keptBefore.length}, after ${kept.length}; lost ${keptBefore.filter((k) => !kept.includes(k)).join('; ') || 'none'}`);
        return { step: '--apply removes exactly the six noisy links and keeps real-name, explicit, manual, remote and typed links, including a typed_ner mention edge', status: 'pass', detail: `deleted ${r.details.deleted_edges}, ${kept.length} other links unchanged` };
      });

      await step(kind, record, 'a second --apply removes 0', async () => {
        const before = (await links()).map(key).sort();
        const out = await runRepair(['prune-noisy-mentions', '--apply', '--json']);
        const r = out.results[0]!;
        expectThat(r.details.deleted_edges === 0 && r.applied === 0 && r.affected === 0, `the second apply deleted ${r.details.deleted_edges} edges (affected ${r.affected}, applied ${r.applied})`);
        expectThat(JSON.stringify((await links()).map(key).sort()) === JSON.stringify(before), 'the second apply changed the links');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
};
