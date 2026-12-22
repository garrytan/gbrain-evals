/**
 * Test preload: no test writes to the feature-finding queue a shell configured.
 *
 * Tests write synthetic receipts, and each write runs the post-result hook, so an exported EVAL_FEATURE_FINDING_QUEUE_DIR
 * would fill a real queue with fixtures. Blank, not deleted, for the reason in no-provider-keys.ts: a child bun process
 * loads .env files, which never overwrite a set variable. A test that needs a queue directory sets its own.
 */
process.env.EVAL_FEATURE_FINDING_QUEUE_DIR = '';
