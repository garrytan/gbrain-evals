/**
 * Validates root CITATION.cff against Citation File Format (CFF) 1.2.0 requirements and
 * repository attribution policy (responsible human/project attribution, no DOI minting,
 * no model authorship, matching MIT license and repository URL). Keyless.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dir, '..', '..');
const CFF_PATH = join(ROOT, 'CITATION.cff');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  license: string;
  repository: { url: string };
};

interface CffAuthor {
  'family-names'?: string;
  'given-names'?: string;
  name?: string;
  alias?: string;
}

interface CffDocument {
  'cff-version'?: string;
  title?: string;
  message?: string;
  type?: string;
  authors?: CffAuthor[];
  'repository-code'?: string;
  url?: string;
  license?: string;
  abstract?: string;
  keywords?: string[];
  doi?: unknown;
  identifiers?: Array<{ type?: string; value?: string }>;
}

const MODEL_AUTHOR_PATTERN = /\b(claude|opus|sonnet|haiku|fable|gpt|astra|sol|gemini|neon|carbon|particle-1|grok|deepseek|llama|llm|capy)\b/i;

function loadCff(): CffDocument {
  const raw = readFileSync(CFF_PATH, 'utf8');
  const parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  expect(parsed).toBeObject();
  return parsed as CffDocument;
}

describe('CITATION.cff conforms to CFF 1.2.0 and project attribution policy', () => {
  test('parses as valid YAML with required CFF 1.2.0 fields', () => {
    const doc = loadCff();
    expect(doc['cff-version']).toBe('1.2.0');
    expect(typeof doc.title).toBe('string');
    expect(doc.title!.trim().length).toBeGreaterThan(5);
    expect(typeof doc.message).toBe('string');
    expect(doc.message!.trim().length).toBeGreaterThan(10);
    expect(doc.type).toBe('software');
    expect(typeof doc.abstract).toBe('string');
    expect(doc.abstract!.toLowerCase()).toContain('external memory');
  });

  test('model-author guard catches model names and allows human/project attribution', () => {
    for (const bad of ['Claude Opus 5.5', 'openai/gpt-6.3-astra', 'Gemini 4 Neon', 'Capy', 'particle-1']) {
      expect(MODEL_AUTHOR_PATTERN.test(bad)).toBe(true);
    }
    for (const ok of ['Garry Tan', 'garrytan/gbrain-evals']) {
      expect(MODEL_AUTHOR_PATTERN.test(ok)).toBe(false);
    }
  });

  test('attributes responsible human/project authors with zero model authorship', () => {
    const doc = loadCff();
    expect(Array.isArray(doc.authors)).toBe(true);
    expect(doc.authors!.length).toBeGreaterThan(0);
    for (const author of doc.authors!) {
      const hasPerson = typeof author['family-names'] === 'string' && typeof author['given-names'] === 'string';
      const hasEntity = typeof author.name === 'string';
      expect(hasPerson || hasEntity).toBe(true);
      const rendered = [author['given-names'], author['family-names'], author.name, author.alias].filter(Boolean).join(' ');
      expect(MODEL_AUTHOR_PATTERN.test(rendered)).toBe(false);
    }
    expect(doc.authors!.some(a => a['family-names'] === 'Tan' && a['given-names'] === 'Garry')).toBe(true);
  });

  test('matches package.json license and repository URL, includes keywords, and registers no DOI', () => {
    const doc = loadCff();
    expect(doc.license).toBe(PKG.license);
    expect(doc['repository-code']).toBe('https://github.com/garrytan/gbrain-evals');
    expect(doc.url).toBe('https://github.com/garrytan/gbrain-evals');
    expect(PKG.repository.url).toContain('garrytan/gbrain-evals');
    expect(Array.isArray(doc.keywords)).toBe(true);
    expect(doc.keywords!.length).toBeGreaterThanOrEqual(4);
    for (const kw of doc.keywords!) {
      expect(typeof kw).toBe('string');
      expect(kw.trim().length).toBeGreaterThan(0);
    }
    expect(doc.doi).toBeUndefined();
    const doiIds = (doc.identifiers ?? []).filter(id => id.type === 'doi');
    expect(doiIds).toEqual([]);
  });
});
