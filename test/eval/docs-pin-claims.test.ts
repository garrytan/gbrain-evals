import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { warnOrThrow } from '../../scripts/warn-only.ts';

const ROOT = join(import.meta.dir, '..', '..');
const pin = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies.gbrain as string;
const sha = /#([a-f0-9]{40})$/.exec(pin)?.[1];
const PIN_PAGE = 'docs/gbrain-under-test.md';

const INSTALL_CLAIM = /installed by this repository|this repository (?:currently |now )?(?:installs|pins)|library installed here|pinned (?:version|at) `|`package\.json` declares|declared in `package\.json`/i;
const COMMIT_OR_RELEASE = /`[a-f0-9]{7,40}`|\bv?\d+\.\d+\.\d+\.\d+\b/g;
const release = JSON.parse(readFileSync(join(ROOT, 'node_modules/gbrain/package.json'), 'utf8')).version as string;

function claimSentences(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ');
  return prose.split(/(?<=[.!?])\s+/).filter(sentence => INSTALL_CLAIM.test(sentence));
}

/**
 * Sentences in a page's current state, above its `## Changelog`, claiming what this repository installs. The pin page
 * names the package.json pin; every other page links to that page's pin section and names no commit or release of its
 * own, so a re-pin (eval/runner/gbrain-pin.ts) changes one page. `loose` breaks that but names the installed release or
 * commit, and holds no other number or hash, so it is true today. Everything else that breaks it is `wrong`.
 */
function installClaims(file: string, text: string): { wrong: string[]; loose: string[] } {
  const isPin = (name: string) => name.replace(/^v/, '') === release || (/^`/.test(name) && sha!.startsWith(name.replaceAll('`', '')));
  const out = { wrong: [] as string[], loose: [] as string[] };
  for (const s of claimSentences(text.split('\n## Changelog\n')[0]!)) {
    const names = s.match(COMMIT_OR_RELEASE) ?? [];
    if (file === PIN_PAGE ? s.includes(sha!.slice(0, 7)) : !names.length && s.includes('gbrain-under-test.md#the-pin')) continue;
    const isTrue = file !== PIN_PAGE && names.length > 0 && names.every(isPin) && !/\d|\b[a-f]{7,40}\b/i.test(s.replace(COMMIT_OR_RELEASE, ''));
    if (isTrue) out.loose.push(s); else out.wrong.push(`${file}: ${s}`);
  }
  return out;
}

const wrongClaims = (file: string, text: string) => installClaims(file, text).wrong;

const DOCS = [
  'README.md',
  ...readdirSync(join(ROOT, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`),
  ...readdirSync(join(ROOT, 'eval')).filter(f => f.endsWith('.md')).map(f => `eval/${f}`),
];

describe('documentation names the installed gbrain pin on one page (audit B1)', () => {
  test('package.json pins gbrain to an exact commit', () => {
    expect(sha).toMatch(/^[a-f0-9]{40}$/);
  });

  test('the pin page names the package.json pin, and every other install claim links there instead; one that only repeats the pin correctly warns', () => {
    expect(claimSentences(readFileSync(join(ROOT, PIN_PAGE), 'utf8')).some(s => s.includes(sha!.slice(0, 9)))).toBe(true);
    const claims = DOCS.map(file => ({ file, ...installClaims(file, readFileSync(join(ROOT, file), 'utf8')) }));
    expect(claims.flatMap(c => c.wrong)).toEqual([]);
    for (const { file, loose } of claims) for (const s of loose) warnOrThrow('repeated-pin', file, `says which gbrain is installed instead of linking to ${PIN_PAGE}: ${s}`);
  });

  test('the checker recognizes the historical false claim', () => {
    const old = 'These recommendations refer to gbrain v0.48.4.0, commit `2efaaf8f`, the library\ninstalled by this repository.';
    expect(claimSentences(old)).toHaveLength(1);
    expect(wrongClaims(PIN_PAGE, old)).toHaveLength(1);
    expect(wrongClaims('README.md', old)).toHaveLength(1);
  });

  test('a hub that names another commit or release, even beside the link, fails; naming the installed one is only loose', () => {
    expect(wrongClaims('eval/README.md', 'Every runner loads the gbrain declared in `package.json`: master `6ce7195b4` as `gbrain`.')).toHaveLength(1);
    expect(wrongClaims('docs/settings.md', 'This repository installs gbrain v0.60.733.0 ([the pin](gbrain-under-test.md#the-pin)).')).toHaveLength(1);
    const repeated = `This repository installs gbrain v${release}, commit \`${sha!.slice(0, 9)}\`.`;
    expect(installClaims('docs/settings.md', repeated)).toEqual({ wrong: [], loose: [repeated] });
    expect(installClaims(PIN_PAGE, repeated)).toEqual({ wrong: [], loose: [] });
    for (const claim of ['commit deadbeef', 'commit [`deadbee`](https://example.com/commit/deadbeef)', `v${release} (commit deadbeef)`, `v${release} (commit 1234567)`, `v${release}, not v0.48`, "gbrain's previous release"]) {
      expect(installClaims('docs/settings.md', `This repository installs gbrain ${claim}.`).wrong).toHaveLength(1);
    }
    expect(wrongClaims('docs/settings.md', "This repository installs gbrain's newest release ([the pin](gbrain-under-test.md#the-pin)).")).toEqual([]);
  });
});
