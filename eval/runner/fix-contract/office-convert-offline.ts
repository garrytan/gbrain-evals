/**
 * Fix contract check: Office files, spreadsheets and vector images import as searchable notes with no network call.
 * Imports real files through the user's own path, `runImport` (what `gbrain import <dir> --convert-documents` runs).
 */
import { deflateRawSync, crc32 } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import type { ContractCheck } from '../fix-contract-checks.ts';
import { expectThat, oneLine, step } from '../fix-contract-checks.ts';

/**
 * Contract derived from gbrain PR #11186 (squash 643b5666102ca75c42db184818a17a18291272b5, parent 0b9bb486b6), cited at gbrain master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9:
 *
 * - `gbrain import <dir>` skips .docx, .xlsx, .pptx, .csv, .tsv and .svg by default and converts them only when the user
 *   passes `--convert-documents` (src/commands/import.ts:327 parses the flag, :600 adds the convertible files to the walk,
 *   :755 sends each one to the converter before the ordinary markdown import; src/commands/import-document.ts, the opt-in
 *   walk; test/converters/capture-import-admission.test.ts:141-181, "skips documents by default and converts them with
 *   --convert-documents").
 * - The convertible extensions are .docx .xlsx .pptx .csv .tsv .svg (src/commands/import-admission.ts:22-34). Each file is
 *   read (bounded, no symlinks), converted in process by the document converter registry
 *   (src/commands/import-admission.ts:156-157, convertAndSerialize; src/core/converters/registry.ts, docx/xlsx/pptx/csv/svg
 *   converters) and written as a markdown page whose slug is `<path>-<extension>`, for example `reports/plan-docx`
 *   (src/commands/import-admission.ts:36-60, deriveConvertedDocumentSlug). The text of the document is the page body, so a
 *   plain keyword search finds the page (test/converters/capture-import-admission.test.ts:168-179 reads the page text back).
 * - The page is written through importFromContent with `source_kind: 'document-import'`
 *   (src/commands/import-admission.ts:244-262). The conversion is pure in-process XML, ZIP and CSV parsing: no OCR, no
 *   model and no network call. Raster images (png, jpg, heic) carry no text without OCR, so the PR gives them no text
 *   path and this check leaves them out. The vector image (.svg) does have one: its title and text elements become the page.
 * - A hostile file is refused with a typed error, not imported and not a crash: a ZIP entry whose declared compression
 *   ratio is past the limit raises DocumentConversionError `document_limit_exceeded` with reason `zip_member_ratio_limit`
 *   (src/core/converters/guards/zip-guard.ts:681-686; test/converters/zip-guard.test.ts:29-42). `runImport` counts it
 *   as an error for that file and still imports the others in the same run (src/commands/import.ts:798 and :827).
 * - The control is a plain markdown file imported by the same run: it is searchable. A search for each invented token
 *   returns the page that came from its file, and a token from one file never returns another file's page.
 * - Rust: not served at master. The first import of any file, even the plain markdown control, is refused by the engine with
 *   engine_capability_missing ("This brain's engine does not support readLedgerSource yet (it needs the persistence_journal
 *   capability)"), so the control step records engine_not_supported_by_runner and the check never passes there.
 */
const TOKENS = {
  control: 'ctrlmdquillfern', docx: 'docxbramblewick', xlsx: 'xlsxthistledown', pptx: 'pptxmarigoldrun', csv: 'csvlanternbay', svg: 'svgcobbleharbor',
  guardOk: 'guardokpebblecove', bomb: 'bombnever',
} as const;
type Kind = 'docx' | 'xlsx' | 'pptx' | 'csv' | 'svg';
const SLUGS: Record<Kind | 'control', string> = {
  control: 'notes/control-note', docx: 'reports/plan-docx', xlsx: 'reports/budget-xlsx', pptx: 'reports/deck-pptx', csv: 'reports/people-csv', svg: 'reports/chart-svg',
};

// ─── Tiny in-memory ZIP and Office writers (gbrain's own tests do the same in test/helpers/synthetic-documents.ts) ───
function zip(entries: Array<{ name: string; data: string | Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    const comp = deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw) >>> 0;
    const name = Buffer.from(e.name, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(raw.length, 22); lfh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lfh, name, comp]);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, name]));
    locals.push(local);
    offset += local.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}
const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const CT = { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` };
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

const docxBytes = (text: string) => zip([CT, { name: 'word/document.xml', data:
  `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Plan for acme-example</w:t></w:r></w:p><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>` }]);
const xlsxBytes = (text: string) => zip([CT,
  { name: 'xl/workbook.xml', data: `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>` },
  { name: 'xl/_rels/workbook.xml.rels', data: `${XML}<Relationships xmlns="${RELS_NS}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
  { name: 'xl/worksheets/sheet1.xml', data: `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Team</t></is></c><c r="B1" t="inlineStr"><is><t>Note</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>widget-co</t></is></c><c r="B2" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>` }]);
const pptxBytes = (text: string) => zip([CT,
  { name: 'ppt/presentation.xml', data: `${XML}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${REL}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>` },
  { name: 'ppt/_rels/presentation.xml.rels', data: `${XML}<Relationships xmlns="${RELS_NS}"><Relationship Id="rId1" Type="${REL}/slide" Target="slides/slide1.xml"/></Relationships>` },
  { name: 'ppt/slides/slide1.xml', data: `${XML}<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>`
    + `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Launch Overview</a:t></a:r></a:p></p:txBody></p:sp>`
    + `<p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>` }]);
const csvText = (text: string) => `name,note\nalice-example,${text}\n`;
const svgText = (text: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>Pipeline</title><text>${text}</text></svg>`;

/** A ZIP whose one entry is 2 MiB of one letter, so it declares a compression ratio near 1000x (the PR's own zip bomb shape). */
const bombDocx = () => zip([CT, { name: 'word/document.xml', data: Buffer.alloc(2 * 1024 * 1024, 0x41) }]);

type Importer = { runImport(e: BrainEngine, args: string[], o?: Record<string, unknown>): Promise<{ imported: number; skipped: number; errors: number; failures: Array<{ path: string; error: string }> }> };
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  try { return await fn(); } finally { console.error = error; console.log = log; }
};
const slugsFor = async (engine: BrainEngine, token: string) => [...new Set((await engine.searchKeyword(token, { limit: 20 })).map((r) => r.slug))].sort();

export const officeConvertOfflineCheck: ContractCheck = {
  id: 'office-convert-offline',
  title: 'Word, Excel, PowerPoint, CSV and SVG files convert to searchable notes offline with gbrain import --convert-documents, and a zip bomb is refused',
  pr: 11186,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const importer = await ctx.load<Importer>('src/commands/import.ts');
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'fixc-office-'));
    try {
      const dir = join(root, 'brain');
      mkdirSync(join(dir, 'notes'), { recursive: true });
      mkdirSync(join(dir, 'reports'), { recursive: true });
      writeFileSync(join(dir, 'notes', 'control-note.md'), `# Control Note\n\nA plain note about ${TOKENS.control} written by alice-example.\n`);
      writeFileSync(join(dir, 'reports', 'plan.docx'), docxBytes(`The ${TOKENS.docx} initiative is owned by alice-example.`));
      writeFileSync(join(dir, 'reports', 'budget.xlsx'), xlsxBytes(`${TOKENS.xlsx} budget line`));
      writeFileSync(join(dir, 'reports', 'deck.pptx'), pptxBytes(`The ${TOKENS.pptx} milestone ships in Q4.`));
      writeFileSync(join(dir, 'reports', 'people.csv'), csvText(`${TOKENS.csv} contact`));
      writeFileSync(join(dir, 'reports', 'chart.svg'), svgText(`${TOKENS.svg} stage`));

      // Default import: documents are opt-in, so only the markdown note lands. This is also the control for the search.
      const control = await step(kind, record, 'control: a plain markdown note imported with no flag is searchable, and the documents stay skipped without --convert-documents', async () => {
        const run = await quiet(() => importer.runImport(engine, [dir, '--no-embed']));
        expectThat(run.errors === 0 && run.imported === 1, `the default import imported ${run.imported} files with ${run.errors} errors, expected only the one markdown note`);
        const hit = await slugsFor(engine, TOKENS.control);
        expectThat(JSON.stringify(hit) === JSON.stringify([SLUGS.control]), `a keyword search for the markdown note's word found ${JSON.stringify(hit)}, not [${SLUGS.control}]`);
        for (const k of ['docx', 'xlsx', 'pptx', 'csv', 'svg'] as const) {
          expectThat((await engine.getPage(SLUGS[k])) === null, `${SLUGS[k]} exists after a default import that did not ask for conversion`);
        }
      });
      if (control.status !== 'pass') return;

      const converted = await step(kind, record, 'import --convert-documents converts the five document files into pages, with no errors', async () => {
        const run = await quiet(() => importer.runImport(engine, [dir, '--convert-documents', '--no-embed']));
        const seen = `imported ${run.imported}, skipped ${run.skipped}, errors ${run.errors}${run.failures.length ? `, first failure ${run.failures[0]!.path}: ${oneLine(run.failures[0]!.error)}` : ''}`;
        expectThat(run.errors === 0 && run.imported === 5, `${seen}; expected the 5 documents imported with no errors (the .docx, .xlsx, .pptx, .csv and .svg files were not converted)`);
        for (const k of ['docx', 'xlsx', 'pptx', 'csv', 'svg'] as const) {
          expectThat((await engine.getPage(SLUGS[k])) !== null, `no page ${SLUGS[k]} after the conversion import (${seen})`);
        }
        return { step: 'import --convert-documents converts the five document files into pages, with no errors', status: 'pass', detail: seen };
      });
      if (converted.status !== 'pass') return;

      for (const k of ['docx', 'xlsx', 'pptx', 'csv', 'svg'] as const) {
        await step(kind, record, `a keyword search for the ${k} file's invented word finds its page, and only that page`, async () => {
          const hit = await slugsFor(engine, TOKENS[k]);
          expectThat(JSON.stringify(hit) === JSON.stringify([SLUGS[k]]), `the search for "${TOKENS[k]}" found ${JSON.stringify(hit)}, expected [${SLUGS[k]}]`);
          const page = await engine.getPage(SLUGS[k]);
          expectThat(!!page && page.compiled_truth.includes(TOKENS[k]), `the page ${SLUGS[k]} body does not hold the converted text`);
        });
      }

      await step(kind, record, 'a second --convert-documents import changes nothing (every file unchanged, no errors)', async () => {
        const run = await quiet(() => importer.runImport(engine, [dir, '--convert-documents', '--no-embed']));
        expectThat(run.errors === 0 && run.imported === 0, `the repeat import imported ${run.imported} with ${run.errors} errors, expected 0 imported and 0 errors`);
      });

      await step(kind, record, 'a zip bomb .docx is refused with its typed limit error while a good .docx beside it still imports', async () => {
        const guardDir = join(root, 'guard');
        mkdirSync(guardDir, { recursive: true });
        writeFileSync(join(guardDir, 'good.docx'), docxBytes(`The ${TOKENS.guardOk} note.`));
        writeFileSync(join(guardDir, 'bomb.docx'), bombDocx());
        const run = await quiet(() => importer.runImport(engine, [guardDir, '--convert-documents', '--no-embed']));
        const bad = run.failures.find((f) => f.path.endsWith('bomb.docx'));
        const seen = `imported ${run.imported}, errors ${run.errors}, failures ${JSON.stringify(run.failures.map((f) => [f.path, oneLine(f.error).slice(0, 140)]))}`;
        expectThat((await engine.getPage('good-docx')) !== null && JSON.stringify(await slugsFor(engine, TOKENS.guardOk)) === JSON.stringify(['good-docx']), `the good .docx beside the bomb did not import and search (${seen})`);
        expectThat(!!bad && /document_limit_exceeded|compression ratio/.test(bad.error), `the bomb was not refused with its limit error (${seen})`);
        expectThat(run.errors === 1 && (await engine.getPage('bomb-docx')) === null, `the bomb left a page or the run counted ${run.errors} errors (${seen})`);
        return { step: 'a zip bomb .docx is refused with its typed limit error while a good .docx beside it still imports', status: 'pass', detail: seen };
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
};
