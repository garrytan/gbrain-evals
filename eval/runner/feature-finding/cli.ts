#!/usr/bin/env bun
/**
 * Looks for product findings in this checkout's finished results, for maintainers:
 *   bun eval/runner/feature-finding/cli.ts nightly-reconcile
 *
 * It has no options. EVAL_FEATURE_FINDING_DISABLED=1 turns it off.
 */

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { reconcile } from './reconcile.ts';

const CHECKOUT = join(import.meta.dir, '../../..');

/** root is another checkout only in tests. */
export function main(argv: readonly string[], { root = CHECKOUT, atTerminal = Boolean(process.stderr.isTTY) } = {}): number {
  if (argv.length !== 1 || argv[0] !== 'nightly-reconcile') {
    console.error('usage: bun eval/runner/feature-finding/cli.ts nightly-reconcile\nIt has no options.');
    return 2;
  }
  if (process.env.EVAL_FEATURE_FINDING_DISABLED === '1') {
    console.log(JSON.stringify({ switched_off: true, reason: 'EVAL_FEATURE_FINDING_DISABLED=1: read no results and wrote nothing' }));
    return 0;
  }
  const showPath = atTerminal ? (path: string) => console.error(`not allowed: ${JSON.stringify(path)}`) : undefined;
  const out = reconcile(realpathSync(root), { showPath });
  console.log(JSON.stringify(out, null, 2));
  return out.stopped || out.conflicts > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
