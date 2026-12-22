/**
 * Wording checks for tests, which warn or fail as docs/warn-only-checks.json says. Checks for spending, private names
 * and evidence don't belong here; keep those as expect() calls.
 */
import { warnOrThrow } from '../../scripts/warn-only.ts';

/** The lines of `text` that match `pattern`, as "lines 3, 9", or null. */
function linesWith(text: string, pattern: RegExp): string | null {
  const hits = text.split('\n').flatMap((line, i) => (pattern.test(line) ? [i + 1] : []));
  return hits.length ? `line${hits.length > 1 ? 's' : ''} ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ` and ${hits.length - 5} more` : ''}` : null;
}

/** Warns about long dashes. `file` is the page, or the source file that writes `text`. */
export function warnOnDashes(file: string, text: string, dashes = /\u2014/): void {
  const at = linesWith(text, dashes);
  warnOrThrow('dashes', file, at && `long dash on ${at}`);
}

/** Warns about our internal rule codes, such as R79. */
export function warnOnRuleCodes(file: string, text: string, codes = /\bR\d{2,3}\b/): void {
  const at = linesWith(text, codes);
  warnOrThrow('rule-codes', file, at && `internal rule code on ${at}`);
}

/** Warns when `text`, with its line breaks folded, no longer holds `sentence` word for word. */
export function warnUnlessSentence(file: string, text: string, sentence: string): void {
  warnOrThrow('exact-sentences', file, text.replace(/\s+/g, ' ').includes(sentence) ? null : `sentence missing or reworded: "${sentence}"`);
}
