/** Every missed-bug check, in report order (see eval/runner/missed-bug-checks.ts). */
import type { MissedBugCheck } from '../missed-bug-checks.ts';
import { CITATION_CHECKS } from './citations.ts';
import { FACTS_CHECKS } from './facts.ts';

export const MISSED_BUG_CHECKS: readonly MissedBugCheck[] = [...FACTS_CHECKS, ...CITATION_CHECKS];
