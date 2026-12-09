/** The fix contract checks added after the first two (see ../fix-contract-checks.ts for the harness and its CLI). */
import type { ContractCheck } from '../fix-contract-checks.ts';
import { duplicatesReaderPolicyCheck } from './duplicates-reader-policy.ts';
import { officeConvertOfflineCheck } from './office-convert-offline.ts';
import { attendeeLinksBackfillCheck } from './attendee-links-backfill.ts';
import { commonWordMentionsCheck } from './common-word-mentions.ts';
import { distinctFactsDedupCheck } from './distinct-facts-dedup.ts';

export const EXTRA_CONTRACT_CHECKS: readonly ContractCheck[] = [duplicatesReaderPolicyCheck, officeConvertOfflineCheck, attendeeLinksBackfillCheck, commonWordMentionsCheck, distinctFactsDedupCheck];
