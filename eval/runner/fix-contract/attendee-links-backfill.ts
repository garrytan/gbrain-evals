/**
 * Fix contract check for gbrain PR #11163: meeting and transcript attendees are linked on import, and an older
 * brain gets the missing links from a dry-run-first, idempotent batched backfill. See ../fix-contract-checks.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import type { CheckStep, ContractCheck } from '../fix-contract-checks.ts';
import { expectThat, oneLine, step, toolJson } from '../fix-contract-checks.ts';

/**
 * Contract derived from gbrain PR #11163 (squash 3752997fb98acc4b6131d230d0af5d1d87cdae6d, parent 575a7245bd), cited at gbrain master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9:
 *
 * - A page is an attendance origin when it is a meeting, transcript, conversation or call page, a `source` page with a
 *   meeting/transcript/call subtype or under meetings/, transcripts/ or calls/, or a `note` with a meeting/transcript/call
 *   legacy_type (src/core/attendance-extraction.ts:57, isAttendanceOriginPage). Before the fix only `meeting` pages were
 *   (parent derived-links.ts and link-extraction.ts tested `type === 'meeting'`; Rust mirror: link_queries.rs
 *   is_attendance_origin_page, "exact parity").
 * - Importing such a page links each person it names to it with `attended` automatically, with zero model calls. Evidence
 *   is the frontmatter attendees/participants/people/speakers fields (strings, `Name <email>`, bare emails, wikilinks),
 *   `Attendees:` / `Present:` headers and sections, and transcript speaker turns (`[00:00:20] Bob Example: ...`,
 *   `**Alice Example** (00:00:05): ...`). The edge runs person -> origin page and each person is linked exactly once
 *   (src/core/link-extraction.ts:773, :885, :2043; src/commands/extract.ts:541; src/core/attendance-extraction.ts:603,
 *   extractPlainTextBodyAttendees; test/meeting-transcript-attended-extraction.test.ts:145, the transcript/source/
 *   conversation/legacy-note test).
 * - Importing the same page again does not add a second edge (test/backfill-attended-repair.test.ts:194-198, idempotent rerun).
 * - `gbrain repair backfill-attended` (src/commands/repair.ts:54 and :711; src/core/repair/backfill-attended.ts:323,
 *   runBackfillAttended) scans older origin pages in keyset-cursor batches (--batch-size 1..500) and is a dry run
 *   unless --apply: the dry run reports `edges_to_insert` and changes nothing, --apply inserts exactly those edges
 *   (`edges_inserted`) without touching any page row (`knowledge_revision` unchanged). A second --apply inserts 0, adds no
 *   duplicate and leaves the same link set (test/backfill-attended-repair.test.ts:141-198, the dry-run/--apply/idempotent test).
 * - Rust: put_page, the import surface that derives links, and runBackfillAttended both read through executeRaw
 *   (src/core/engine-sql/attendance-backfill.ts:52), which the Rust engine refuses as raw_sql
 *   (src/core/rust-engine/members.ts:31-32). The control step therefore records engine_not_supported_by_runner there
 *   (refusal text: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.").
 *   The Rust store does carry the origin rule (link_queries.rs is_attendance_origin_page) but nothing here can reach it
 *   without raw SQL.
 */
const PERSON_A = 'people/alice-example';
const PERSON_B = 'people/bob-example';
const TRANSCRIPT = 'transcripts/2026-06-03-demo';
const MEETING = 'meetings/2026-06-01-kickoff';
const OLD_MEETING = 'meetings/2026-05-02-sync';
const OLD_TRANSCRIPT = 'transcripts/2026-05-03-review';
const OLD_SOURCE = 'sources/2026-05-04-recording';
const PLAIN_NOTE = 'notes/ordinary';

const meetingMd = ['---', 'type: meeting', 'title: Kickoff', 'attendees:', '  - "Alice Example <alice@acme-example.com>"', '---', '# Kickoff', '', 'Agenda for the widget-co launch.'].join('\n');
const transcriptMd = ['---', 'type: transcript', 'title: Demo Call', 'participants:', '  - alice@acme-example.com', '---', '[00:00:12] Bob Example: Hello there.', '[00:00:20] Speaker 1: Testing.'].join('\n');

interface Edge { from: string; to: string; type: string; source: string }
const edgeKey = (e: Edge) => `${e.from} -> ${e.to} [${e.type}/${e.source}]`;

/** Every attended edge into the origins, as sorted keys that keep duplicates, so a double edge shows as a repeated key. */
async function attendedEdges(engine: BrainEngine, origins: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const origin of origins) {
    for (const l of await engine.getBacklinks(origin)) {
      if (l.link_type === 'attended') out.push(edgeKey({ from: l.from_slug, to: l.to_slug, type: l.link_type, source: String(l.link_source ?? 'null') }));
    }
  }
  return out.sort();
}
const dupes = (keys: readonly string[]) => keys.filter((k, i) => keys.indexOf(k) !== i);

interface RepairResult {
  mode: string; pages_scanned: number; pages_matched: number; edges_already_present: number; edges_to_insert: number; edges_inserted: number; batches: number; complete: boolean;
}

export const attendeeLinksBackfillCheck: ContractCheck = {
  id: 'attendee-links-backfill',
  title: 'Meeting and transcript attendees are linked on import exactly once, and the batched backfill adds the missing links idempotently',
  pr: 11163,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const dispatch = await ctx.load<{ dispatchToolCall(e: BrainEngine, name: string, p: Record<string, unknown>, o: Record<string, unknown>): Promise<{ isError?: boolean; content?: Array<{ text?: string }> }> }>('src/mcp/dispatch.ts');
    // put_page is the import surface that also derives links (the engine's own putPage and bare importFromContent write no links).
    const put = async (slug: string, md: string) => {
      // An existing page needs its current revision, as a real re-import does.
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' } as never) as { revision?: string } | null;
      const r = await dispatch.dispatchToolCall(engine, 'put_page', { slug, content: md, ...(snap?.revision ? { expected_revision: snap.revision } : {}) }, { remote: false, sourceId: 'default' });
      try { toolJson<unknown>(r); } catch (e) { throw Object.assign(new Error(`put_page ${slug} failed: ${oneLine(e)}`), { code: (e as { code?: string }).code }); }
    };
    const seedPeople = async () => {
      for (const [slug, title, fm] of [[PERSON_A, 'Alice Example', { email: 'alice@acme-example.com' }], [PERSON_B, 'Bob Example', { aliases: ['bobdev'] }]] as const) {
        await engine.putPage(slug, { type: 'person', title, compiled_truth: `Profile for ${title}.`, timeline: '', frontmatter: { type: 'person', title, ...fm } } as never, { sourceId: 'default' } as never);
      }
    };

    // ── (a) import links attendees automatically, exactly once ─────────────────────────────────────────────────────
    const control = await step(kind, record, 'control: with both people pages present, a plain markdown link to a person is visible', async () => {
      await seedPeople();
      await put('notes/plain-ref', ['---', 'type: note', 'title: Plain Reference', '---', 'Talked to [Alice Example](people/alice-example) about the widget-co launch.'].join('\n'));
      const links = await engine.getLinks('notes/plain-ref');
      expectThat(links.some((l) => l.to_slug === PERSON_A), `the plain link from notes/plain-ref to ${PERSON_A} is not visible (links: ${JSON.stringify(links.map((l) => `${l.to_slug}/${l.link_type}`))})`);
    });
    if (control.status !== 'pass') return;

    await step(kind, record, 'importing a meeting page links its frontmatter attendee with attended, once', async () => {
      await put(MEETING, meetingMd);
      const got = await attendedEdges(engine, [MEETING]);
      expectThat(got.filter((k) => k.startsWith(PERSON_A)).length === 1, `${MEETING} has ${JSON.stringify(got)}; expected one ${PERSON_A} attended edge`);
    });
    await step(kind, record, 'importing a transcript page links its participant and its speaker turn with attended, once each', async () => {
      await put(TRANSCRIPT, transcriptMd);
      const got = await attendedEdges(engine, [TRANSCRIPT]);
      const want = [PERSON_A, PERSON_B].map((p) => `${p} -> ${TRANSCRIPT}`);
      const seen = got.map((k) => k.replace(/ \[.*$/, '')).sort();
      expectThat(JSON.stringify(seen) === JSON.stringify(want), `${TRANSCRIPT} has attended edges ${JSON.stringify(got)}; expected exactly ${JSON.stringify(want)} (a transcript page is not an attendance origin before the fix)`);
    });
    await step(kind, record, 're-importing the same meeting and transcript pages adds no duplicate edge', async () => {
      const before = await attendedEdges(engine, [MEETING, TRANSCRIPT]);
      expectThat(before.length === 3, `the control expected 3 edges before the re-import, saw ${JSON.stringify(before)}`);
      for (const round of [0, 1]) {
        // Round 0 sends the identical text; round 1 edits only the prose body, so the page is rewritten and its links re-derived.
        await put(MEETING, round ? `${meetingMd}\n\nFollow-up notes.` : meetingMd);
        await put(TRANSCRIPT, round ? `${transcriptMd}\n[00:00:30] Bob Example: One more point.` : transcriptMd);
      }
      const after = await attendedEdges(engine, [MEETING, TRANSCRIPT]);
      expectThat(dupes(after).length === 0 && JSON.stringify(after) === JSON.stringify(before), `after the re-import the edges are ${JSON.stringify(after)}; before ${JSON.stringify(before)}; duplicates ${JSON.stringify(dupes(after))}`);
    });

    // ── (b) the backfill repairs older pages that lack the links ───────────────────────────────────────────────────
    // Older pages are written straight to the engine, as an import from before the fix left them: the page rows exist, no links.
    const oldOrigins = [OLD_MEETING, OLD_TRANSCRIPT, OLD_SOURCE] as const;
    const seeded = await step(kind, record, 'control: older meeting, transcript and recording pages exist with no attended edge yet', async () => {
      const page = (slug: string, type: string, fm: Record<string, unknown>, body: string) =>
        engine.putPage(slug, { type, title: String(fm.title), compiled_truth: body, timeline: '', frontmatter: { type, ...fm } } as never, { sourceId: 'default' } as never);
      await page(OLD_MEETING, 'meeting', { title: 'Sync' }, 'Participants: Alice Example (Acme), Bob Example');
      await page(OLD_TRANSCRIPT, 'transcript', { title: 'Review Call', speakers: ['bobdev'] }, '**Alice Example** (00:00:10): Welcome.\n**Unknown speaker** (00:00:20): Hi.');
      await page(OLD_SOURCE, 'source', { title: 'Recording', subtype: 'transcript' }, 'Present: Alice Example');
      await page(PLAIN_NOTE, 'note', { title: 'Ordinary Note' }, 'Attendees: Alice Example');
      for (const slug of oldOrigins) expectThat((await engine.getPage(slug)) != null, `the older page ${slug} was not stored`);
      const got = await attendedEdges(engine, oldOrigins);
      expectThat(got.length === 0, `the older pages already have attended edges: ${JSON.stringify(got)}`);
    });
    if (seeded.status !== 'pass') return;
    const importEdges = await attendedEdges(engine, [MEETING, TRANSCRIPT]);

    const home = mkdtempSync(join(tmpdir(), 'fixc-attendee-backfill-'));
    const repair = async (...args: string[]): Promise<RepairResult> => {
      const mod = await ctx.load<{ runRepairCommand(e: BrainEngine, a: string[]): Promise<void> }>('src/commands/repair.ts');
      const lines: string[] = [];
      const log = console.log;
      const prev = process.env.GBRAIN_HOME;
      process.env.GBRAIN_HOME = home;
      console.log = (...p: unknown[]) => { lines.push(p.map(String).join(' ')); };
      try {
        await mod.runRepairCommand(engine, ['backfill-attended', ...args, '--json']);
      } catch (e) {
        if (/Unknown repair kind|applies only to gbrain repair/.test(oneLine(e))) throw new Error(`gbrain repair has no backfill-attended lane (the parent refuses it: ${oneLine(e)})`);
        throw e;
      } finally {
        console.log = log;
        if (prev === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prev;
      }
      return JSON.parse(lines.join('\n')) as RepairResult;
    };
    try {
      let dry: RepairResult | null = null;
      const dryStep = await step(kind, record, 'a dry run of repair backfill-attended counts the 5 missing edges and changes nothing', async () => {
        dry = await repair('--batch-size', '2');
        const after = await attendedEdges(engine, oldOrigins);
        expectThat(dry.mode === 'dry_run' && dry.edges_to_insert === 5 && dry.edges_already_present === importEdges.length && dry.edges_inserted === 0, `the dry run reported ${JSON.stringify(dry)}; expected dry_run, 5 edges to insert, 0 inserted, ${importEdges.length} already present`);
        expectThat(dry.pages_scanned >= 3 && dry.batches >= 2 && dry.complete, `the dry run scanned ${dry.pages_scanned} pages in ${dry.batches} batches (complete ${dry.complete}); expected 3 or more pages in 2 or more batches of 2`);
        expectThat(after.length === 0, `the dry run wrote edges: ${JSON.stringify(after)}`);
        return { step: 'a dry run of repair backfill-attended counts the 5 missing edges and changes nothing', status: 'pass', detail: `mode ${dry.mode}, ${dry.pages_scanned} pages in ${dry.batches} batches, ${dry.edges_to_insert} to insert, 0 written` };
      });
      if (dryStep.status !== 'pass') return;

      const revisions = async () => engine.executeRaw<{ slug: string; knowledge_revision: string }>('SELECT slug, knowledge_revision FROM pages ORDER BY slug', []);
      let linkSetAfterApply: string[] = [];
      let applied: CheckStep | undefined;
      applied = await step(kind, record, '--apply inserts the missing edges, once each, and leaves page rows untouched', async () => {
        const revBefore = JSON.stringify(await revisions());
        const r = await repair('--batch-size', '2', '--apply');
        linkSetAfterApply = await attendedEdges(engine, [...oldOrigins, MEETING, TRANSCRIPT, PLAIN_NOTE]);
        const added = linkSetAfterApply.filter((k) => oldOrigins.some((o) => k.includes(`-> ${o} `)));
        const want = [`${PERSON_A} -> ${OLD_MEETING}`, `${PERSON_B} -> ${OLD_MEETING}`, `${PERSON_A} -> ${OLD_SOURCE}`, `${PERSON_A} -> ${OLD_TRANSCRIPT}`, `${PERSON_B} -> ${OLD_TRANSCRIPT}`].sort();
        expectThat(r.mode === 'apply' && r.edges_inserted === 5, `--apply reported ${JSON.stringify(r)}; expected mode apply and 5 inserted`);
        expectThat(JSON.stringify(added.map((k) => k.replace(/ \[.*$/, '')).sort()) === JSON.stringify(want), `the backfilled edges are ${JSON.stringify(added)}; expected ${JSON.stringify(want)}`);
        expectThat(dupes(linkSetAfterApply).length === 0, `duplicate edges after --apply: ${JSON.stringify(dupes(linkSetAfterApply))}`);
        expectThat(!linkSetAfterApply.some((k) => k.includes(PLAIN_NOTE)), 'a plain note got an attended edge');
        expectThat(JSON.stringify(await revisions()) === revBefore, 'the backfill changed a page row (knowledge_revision moved)');
        return { step: '--apply inserts the missing edges, once each, and leaves page rows untouched', status: 'pass', detail: `${r.edges_inserted} inserted, ${added.length} edges on the older pages, no duplicate, knowledge_revision unchanged` };
      });
      if (applied.status !== 'pass') return;

      await step(kind, record, 'a second --apply adds 0 edges, no duplicate, and the link set is the same', async () => {
        const r = await repair('--batch-size', '2', '--apply');
        const again = await attendedEdges(engine, [...oldOrigins, MEETING, TRANSCRIPT, PLAIN_NOTE]);
        expectThat(r.edges_inserted === 0 && r.edges_to_insert === 0, `the second run reported ${JSON.stringify(r)}; expected 0 to insert and 0 inserted`);
        expectThat(dupes(again).length === 0 && JSON.stringify(again) === JSON.stringify(linkSetAfterApply), `the link set changed: ${JSON.stringify(again)} vs ${JSON.stringify(linkSetAfterApply)}`);
        return { step: 'a second --apply adds 0 edges, no duplicate, and the link set is the same', status: 'pass', detail: `0 inserted, ${again.length} attended edges, same set` };
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
};
