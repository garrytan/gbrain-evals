/**
 * Checks that warn instead of failing, as docs/warn-only-checks.json says. Only an entry set to "warn" lets a change
 * through: another value, a missing entry, a missing file or broken JSON blocks. scripts/verify-documentation-refresh.py
 * reads the same file for the Python checks.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SETTINGS = join(import.meta.dir, '../docs/warn-only-checks.json');

export function warnsOnly(check: string, settings = SETTINGS): boolean {
  return existsSync(settings) && JSON.parse(readFileSync(settings, 'utf8')).checks[check]?.on_failure === 'warn';
}

/** Prints a warning about `file`; in GitHub Actions, as an annotation on it. */
export function warn(file: string, problem: string): void {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    console.error(`warning: ${file}: ${problem}`);
    return;
  }
  const data = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.error(`::warning file=${data(file).replace(/:/g, '%3A').replace(/,/g, '%2C')},title=Does not block::${data(`${file}: ${problem}`)}`);
}

/** Warns about `problem`, or throws when `check` blocks. Null is no problem. */
export function warnOrThrow(check: string, file: string, problem: string | null, settings = SETTINGS): void {
  if (problem === null) return;
  if (!warnsOnly(check, settings)) throw new Error(`${file}: ${problem}`);
  warn(file, problem);
}
