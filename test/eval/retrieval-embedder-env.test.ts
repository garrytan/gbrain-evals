import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_RETRIEVAL_DIMENSIONS,
  DEFAULT_RETRIEVAL_EMBEDDER,
  resolveRetrievalEmbedder,
} from '../../eval/runner/retrieval-pins.ts';

describe('resolveRetrievalEmbedder', () => {
  test('keeps the published default when neither variable is set', () => {
    expect(resolveRetrievalEmbedder({})).toEqual({
      embedder: DEFAULT_RETRIEVAL_EMBEDDER,
      dimensions: DEFAULT_RETRIEVAL_DIMENSIONS,
      overridden: false,
    });
  });

  test('treats blank values as unset', () => {
    expect(resolveRetrievalEmbedder({ BRAINBENCH_EMBEDDER: ' ', BRAINBENCH_EMBEDDING_DIMENSIONS: '' }).overridden).toBe(false);
  });

  test('uses a replaced model and marks the run as overridden', () => {
    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text-v1.5',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    })).toEqual({ embedder: 'openai:nomic-embed-text-v1.5', dimensions: 768, overridden: true });
  });

  test('refuses one variable without the other', () => {
    expect(() => resolveRetrievalEmbedder({ BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text-v1.5' })).toThrow(/together/);
    expect(() => resolveRetrievalEmbedder({ BRAINBENCH_EMBEDDING_DIMENSIONS: '768' })).toThrow(/together/);
  });

  test('refuses a model id without a provider prefix', () => {
    expect(() => resolveRetrievalEmbedder({ BRAINBENCH_EMBEDDER: 'nomic', BRAINBENCH_EMBEDDING_DIMENSIONS: '768' })).toThrow(/provider:model/);
  });

  test('refuses dimensions that are not a positive integer', () => {
    for (const bad of ['0', '-1', '76.8', 'abc']) {
      expect(() => resolveRetrievalEmbedder({ BRAINBENCH_EMBEDDER: 'openai:x', BRAINBENCH_EMBEDDING_DIMENSIONS: bad })).toThrow(/positive integer/);
    }
  });
});
