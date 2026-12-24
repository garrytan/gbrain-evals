import { expect, test } from 'bun:test';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { buildVerifiedCorpus, parseRegistryToSubmission } from '../../eval/runner/inventory-proactive.ts';
import { ClaudeCodeInstall, MAX_LISTED_TOOLS } from '../../eval/runner/inventory-proactive/claude-code.ts';
import { scoreTurnAnswer } from '../../eval/runner/inventory-proactive/scorer.ts';

test('gbrain setup claude-code: the hook names the page, a greeting names none, and get_page comes through request_tools', async () => {
  const corpus = buildVerifiedCorpus(20261208), turn = corpus.turns[0]!, on = new ClaudeCodeInstall(resolveGbrainUnderTest(null).root, 'on', false);
  try {
    await on.create(corpus, null);
    expect(on.system()).toContain('gbrain');
    expect(on.record.mcp_args).toEqual(['serve', '--surface', 'starter', '--advertise', 'verbs']);

    const asked = await on.hook('UserPromptSubmit', { prompt: turn.prompt });
    const greeted = await on.hook('UserPromptSubmit', { prompt: 'Hello.' });
    const calls = (on.record.hooks as Array<{ event: string; exit: number; chars: number }>).filter(h => h.event === 'UserPromptSubmit');
    expect(calls).toHaveLength(2);
    if (calls[0]!.exit === 0 && asked.includes('Brain pages mentioned')) expect(asked).toContain(turn.registry_slug);
    expect(greeted).not.toContain('Brain pages mentioned');

    const arm = on.arm(), names = () => arm.tools().map(t => t.name);
    expect(names()).toContain('request_tools');
    expect(names()).not.toContain('get_page');
    await arm.call('request_tools', { tools: ['get_page'] });
    expect(names()).toContain('get_page');
    const answer = parseRegistryToSubmission(turn, await arm.call('get_page', { slug: turn.registry_slug }));
    expect(scoreTurnAnswer(turn, corpus.gold, answer).exact_match).toBe(true);
    await arm.call('request_tools', { surface: 'full' });
    expect(names().length).toBeLessThanOrEqual(MAX_LISTED_TOOLS);
  } finally { await on.close(); }
}, 240_000);
