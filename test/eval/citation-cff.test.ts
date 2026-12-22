/**
 * Validates root CITATION.cff against Citation File Format (CFF) 1.2.0 requirements and
 * repository attribution policy (responsible human/project attribution, no DOI minting,
 * no model authorship, matching MIT license and repository URL). Keyless.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { warnOrThrow } from '../../scripts/warn-only.ts';

const ROOT = join(import.meta.dir, '..', '..');
const CFF_PATH = join(ROOT, 'CITATION.cff');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  license: string;
  repository: { url: string };
};

interface CffAuthor {
  'family-names'?: unknown;
  'given-names'?: unknown;
  name?: unknown;
  alias?: unknown;
}

interface CffIdentifier {
  type?: unknown;
  value?: unknown;
}

interface CffDocument {
  'cff-version'?: unknown;
  title?: unknown;
  message?: unknown;
  type?: unknown;
  authors?: unknown;
  'repository-code'?: unknown;
  url?: unknown;
  license?: unknown;
  abstract?: unknown;
  keywords?: unknown;
  doi?: unknown;
  identifiers?: unknown;
  'preferred-citation'?: unknown;
}

const MODEL_AUTHOR_PATTERN =
  /\b(claude|opus|sonnet|haiku|fable|gpt|astra|sol|gemini|neon|carbon|particle-1|grok|deepseek|llama|llm|capy)\b/i;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateCff(
  raw: string,
  expected: { license: string; repoUrl: string } = {
    license: PKG.license,
    repoUrl: 'https://github.com/garrytan/gbrain-evals',
  },
  settings?: string,
): CffDocument {
  /** A short title or a missing keyword warns (docs/warn-only-checks.json); authors, license, links and DOIs throw. */
  const style = (ok: boolean, problem: string) => warnOrThrow('citation-style', 'CITATION.cff', ok ? null : problem, settings);
  const parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  if (!isPlainObject(parsed)) {
    throw new Error('CITATION.cff root must be a YAML mapping, not an array or scalar');
  }
  const doc = parsed as CffDocument;

  if (doc['cff-version'] !== '1.2.0') {
    throw new Error(`Expected cff-version 1.2.0, got ${String(doc['cff-version'])}`);
  }
  if (!isNonEmptyString(doc.title)) {
    throw new Error('CITATION.cff title must be a non-empty string');
  }
  style(doc.title.trim().length > 5, 'title is 5 characters or shorter');
  if (!isNonEmptyString(doc.message)) {
    throw new Error('CITATION.cff message must be a non-empty string');
  }
  style(doc.message.trim().length > 10, 'message is 10 characters or shorter');
  if (doc.type !== 'software') {
    throw new Error(`Expected type "software", got ${String(doc.type)}`);
  }
  if (doc.abstract !== undefined && typeof doc.abstract !== 'string') {
    throw new Error('CITATION.cff abstract must be a string');
  }
  style(isNonEmptyString(doc.abstract) && doc.abstract.toLowerCase().includes('external memory'), 'abstract does not mention external memory');

  if (!Array.isArray(doc.authors) || doc.authors.length === 0) {
    throw new Error('CITATION.cff must declare at least one author');
  }
  let hasGarryTan = false;
  for (const entry of doc.authors) {
    if (!isPlainObject(entry)) {
      throw new Error('Each CITATION.cff author entry must be a mapping');
    }
    const author = entry as CffAuthor;
    const hasPerson = isNonEmptyString(author['family-names']) && isNonEmptyString(author['given-names']);
    const hasEntity = isNonEmptyString(author.name);
    if (!hasPerson && !hasEntity) {
      throw new Error('Each author must provide non-empty family-names + given-names or non-empty name');
    }
    const rendered = [author['given-names'], author['family-names'], author.name, author.alias]
      .filter(isNonEmptyString)
      .join(' ');
    if (MODEL_AUTHOR_PATTERN.test(rendered)) {
      throw new Error(`Model authorship is forbidden in CITATION.cff: ${rendered}`);
    }
    if (
      isNonEmptyString(author['family-names']) &&
      author['family-names'].trim() === 'Tan' &&
      isNonEmptyString(author['given-names']) &&
      author['given-names'].trim() === 'Garry'
    ) {
      hasGarryTan = true;
    }
  }
  if (!hasGarryTan) {
    throw new Error('CITATION.cff must include Garry Tan as responsible author');
  }

  if (doc.license !== expected.license) {
    throw new Error(`License mismatch: expected ${expected.license}, got ${String(doc.license)}`);
  }
  if (doc['repository-code'] !== expected.repoUrl || doc.url !== expected.repoUrl) {
    throw new Error(`Repository URL mismatch: expected ${expected.repoUrl}`);
  }
  if (doc.keywords !== undefined && !(Array.isArray(doc.keywords) && doc.keywords.every(k => typeof k === 'string'))) {
    throw new Error('CITATION.cff keywords must be a list of strings');
  }
  style(Array.isArray(doc.keywords) && doc.keywords.length >= 4 && doc.keywords.every(isNonEmptyString), 'fewer than 4 keywords, or an empty one');

  // No DOI minting at root, identifiers (case-insensitive), preferred-citation, or doi.org URLs
  if (doc.doi !== undefined) {
    throw new Error('CITATION.cff must not register a top-level doi');
  }
  if (Array.isArray(doc.identifiers)) {
    for (const id of doc.identifiers) {
      if (!isPlainObject(id)) continue;
      const ident = id as CffIdentifier;
      if (isNonEmptyString(ident.type) && ident.type.trim().toLowerCase() === 'doi') {
        throw new Error('CITATION.cff must not register a DOI identifier');
      }
      if (isNonEmptyString(ident.value) && /doi\.org\//i.test(ident.value)) {
        throw new Error('CITATION.cff must not register a doi.org identifier URL');
      }
    }
  }
  if (isPlainObject(doc['preferred-citation']) && doc['preferred-citation'].doi !== undefined) {
    throw new Error('CITATION.cff must not register preferred-citation.doi');
  }
  if (/doi\.org\//i.test(raw)) {
    throw new Error('CITATION.cff must not contain doi.org URLs');
  }

  return doc;
}

describe('CITATION.cff conforms to CFF 1.2.0 and project attribution policy', () => {
  test('root CITATION.cff passes schema, attribution, license, URL, and no-DOI validation', () => {
    const raw = readFileSync(CFF_PATH, 'utf8');
    const doc = validateCff(raw);
    expect(doc['cff-version']).toBe('1.2.0');
    expect(PKG.repository.url).toContain('garrytan/gbrain-evals');
  });

  test('a short title or an off-topic abstract passes with a warning, and a wrong license or author beside them does not; set to "block", they fail', () => {
    const plain = readFileSync(CFF_PATH, 'utf8').replace(/^title: .*$/m, 'title: Eval').replace(/external memory/gi, 'memory');
    const dir = mkdtempSync(join(tmpdir(), 'citation-'));
    const check = (raw: string, on_failure = 'warn') => {
      const settings = join(dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ checks: { 'citation-style': { on_failure } } }));
      return validateCff(raw, undefined, settings);
    };
    const printed = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => check(plain, 'block')).toThrow(/title is 5 characters or shorter/);
      expect(() => check(plain)).not.toThrow();
      expect(printed.mock.calls.flat().join('\n')).toMatch(/title is 5 characters or shorter[\s\S]*abstract does not mention external memory/);
      expect(() => check(plain.replace(/^license: .*$/m, 'license: invalid-test-license'))).toThrow(/License mismatch/);
      expect(() => check(plain.replace(/^abstract:[\s\S]*?\n(?=\S)/m, 'abstract: 5\n'))).toThrow(/abstract must be a string/);
      expect(() => check(plain.replace(/^keywords:[\s\S]*$/m, 'keywords: 5\n'))).toThrow(/keywords must be a list/);
      expect(() => check(plain.replace('family-names: Tan', 'family-names: Nobody'))).toThrow(/Garry Tan/);
    } finally {
      printed.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('validator rejects array roots, whitespace authors, model authors, and case-insensitive/nested DOIs', () => {
    const validBase = readFileSync(CFF_PATH, 'utf8');
    expect(() => validateCff('- not-an-object')).toThrow(/YAML mapping/);
    expect(() =>
      validateCff(validBase.replace('given-names: Garry', 'given-names: "   "')),
    ).toThrow(/non-empty/);
    expect(() =>
      validateCff(validBase.replace('alias: garrytan', 'alias: garrytan\n  - name: openai/gpt-6.3-astra')),
    ).toThrow(/Model authorship/);
    expect(() =>
      validateCff(validBase.replace('alias: garrytan', 'alias: garrytan\n  - name: Claude Opus 5.5')),
    ).toThrow(/Model authorship/);
    expect(() =>
      validateCff(`${validBase}\nidentifiers:\n  - type: DOI\n    value: 10.5281/zenodo.1\n`),
    ).toThrow(/DOI identifier/);
    expect(() =>
      validateCff(`${validBase}\npreferred-citation:\n  type: article\n  doi: 10.5281/zenodo.2\n`),
    ).toThrow(/preferred-citation\.doi/);
    expect(() =>
      validateCff(`${validBase}\nidentifiers:\n  - type: url\n    value: https://doi.org/10.5281/zenodo.3\n`),
    ).toThrow(/doi\.org/);
  });
});
