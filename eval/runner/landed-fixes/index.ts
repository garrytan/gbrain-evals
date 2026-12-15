/** Every landed-fix check, in report order (see eval/runner/landed-fix-checks.ts). */
import type { LandedFixCheck } from '../landed-fix-checks.ts';
import { CONTEXT_AND_SERVE_CHECKS } from './context-and-serve.ts';
import { FACTS_CHECKS } from './facts.ts';
import { SOURCE_SCOPE_CHECKS } from './source-scope.ts';
import { SYNC_AND_SKILLS_CHECKS } from './sync-and-skills.ts';

export const LANDED_FIX_CHECKS: readonly LandedFixCheck[] = [
  ...SOURCE_SCOPE_CHECKS, ...CONTEXT_AND_SERVE_CHECKS, ...SYNC_AND_SKILLS_CHECKS, ...FACTS_CHECKS,
];
