/**
 * Wording checks that warn instead of failing a test, as docs/warn-only-checks.json says. Only an entry set to "warn"
 * lets a change through: another value, a missing entry, a missing file or broken JSON fails the test. Checks for
 * spending, private names and evidence don't belong here; keep those as expect() calls.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SETTINGS = join(import.meta.dir, '../../docs/warn-only-checks.json');

export function checkWording(check: string, file: string, problem: string | null, settings = SETTINGS): void {
  if (problem === null) return;
  const entry = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')).checks[check] : undefined;
  if (entry?.on_failure !== 'warn') throw new Error(`${file}: ${problem}`);
  if (process.env.GITHUB_ACTIONS !== 'true') {
    console.error(`warning: ${file}: ${problem}`);
    return;
  }
  const data = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.error(`::warning file=${data(file).replace(/:/g, '%3A').replace(/,/g, '%2C')},title=Does not block::${data(`${file}: ${problem}`)}`);
}

/** The lines of `text` that match `pattern`, as "lines 3, 9", or null. */
function linesWith(text: string, pattern: RegExp): string | null {
  const hits = text.split('\n').flatMap((line, i) => (line.search(pattern) !== -1 ? [i + 1] : []));
  return hits.length ? `line${hits.length > 1 ? 's' : ''} ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ` and ${hits.length - 5} more` : ''}` : null;
}

/** Warns about long dashes. `file` is the page, or the source file that writes `text`. */
export function warnOnDashes(file: string, text: string, dashes = /\u2014/, settings = SETTINGS): void {
  const at = linesWith(text, dashes);
  checkWording('dashes', file, at && `long dash on ${at}`, settings);
}

/** Warns about our internal rule codes, such as R79. */
export function warnOnRuleCodes(file: string, text: string, codes = /\bR\d{2,3}\b/, settings = SETTINGS): void {
  const at = linesWith(text, codes);
  checkWording('rule-codes', file, at && `internal rule code on ${at}`, settings);
}

/** Warns when `text`, with its line breaks folded, no longer holds `sentence` word for word. */
export function warnUnlessSentence(file: string, text: string, sentence: string, settings = SETTINGS): void {
  checkWording('exact-sentences', file, text.replace(/\s+/g, ' ').includes(sentence) ? null : `sentence missing or reworded: "${sentence}"`, settings);
}
