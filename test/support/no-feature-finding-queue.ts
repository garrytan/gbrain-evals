/**
 * Test preload: no test writes to a feature-finding queue.
 *
 * Tests write synthetic receipts, some of them in the real checkout, and each write runs the post-result hook. The hook is
 * therefore off in tests, so neither the checkout's own queue nor one the shell configured fills with fixtures. The queue
 * folder is blank, not deleted, for the reason in no-provider-keys.ts: a child bun process loads .env files, which never
 * overwrite a set variable. The feature-finding tests turn the hook on for their own temporary repositories.
 */
process.env.EVAL_FEATURE_FINDING_DISABLED = '1';
process.env.EVAL_FEATURE_FINDING_QUEUE_DIR = '';
