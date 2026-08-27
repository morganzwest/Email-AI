/**
 * Stage 1, manifest section 8.3. Rules are evaluated in this exact order and
 * the first rule that returns a decision terminates the cascade.
 *
 * Pure: every fact the rules need is gathered by the caller and handed in, so
 * the whole table is unit testable without a database.
 */
import {
  DUPLICATE_WINDOW_DAYS,
  SENDER_RULE_MIN_N,
  SENDER_RULE_MIN_PURITY,
  type MessageClass,
  type RoutingOutcome,
} from '@mailtriage/contracts';

export type RuleId = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7' | 'R8' | 'R9';

export const RULE_NAME: Record<RuleId, string> = {
  R1: 'shadow_mode',
  R2: 'outbound',
  R3: 'thread_affinity',
  R4: 'sender_address',
  R5: 'sender_domain',
  R6: 'bulk_inclusion_signal',
  R7: 'calendar_or_system',
  R8: 'non_english',
  R9: 'duplicate',
};

export interface SenderPurityHit {
  readonly folderId: string;
  readonly n: number;
  readonly purity: number;
}

export interface ThreadAffinityHit {
  readonly folderId: string;
  /** True when two or more routing-target folders hold this conversation. */
  readonly tied: boolean;
}

export interface PriorDecision {
  readonly folderId: string | null;
  readonly categories: readonly string[];
  readonly folderConfidence: number;
  readonly categoryConfidence: number;
  readonly ageDays: number;
}

export interface PrefilterInput {
  readonly automationMode: 'shadow' | 'assist' | 'auto';
  readonly shadowUntil: Date | null;
  readonly receivedAt: Date | null;
  readonly direction: 'inbound' | 'outbound';
  readonly messageClass: MessageClass;
  readonly language: string | null;
  readonly threadAffinity: ThreadAffinityHit | null;
  readonly addressPurity: SenderPurityHit | null;
  readonly domainPurity: SenderPurityHit | null;
  /** Routing-target folder whose inclusion signals name this sender's domain. */
  readonly bulkSignalFolderId: string | null;
  /** Folder the mailbox designates for calendar and system mail, if configured. */
  readonly systemFolderId: string | null;
  readonly duplicateOf: PriorDecision | null;
}

export interface PrefilterDecision {
  readonly rule: RuleId;
  readonly ruleName: string;
  readonly folderId: string | null;
  readonly folderConfidence: number;
  readonly categories: readonly string[];
  readonly categoryConfidence: number;
  /** Set when the rule dictates the outcome rather than the folder. */
  readonly outcome: RoutingOutcome | null;
  /** False when routing terminated but the message should not be routed at all. */
  readonly routable: boolean;
}

export interface PrefilterResult {
  /** Null when no rule terminated and the cascade continues to stage 2. */
  readonly decision: PrefilterDecision | null;
  /** R1 is not a terminator: it forces the outcome at commit time. */
  readonly forceShadowOutcome: boolean;
}

const THREAD_AFFINITY_CONFIDENCE = 0.97;
const THREAD_AFFINITY_TIED_CONFIDENCE = 0.8;
const SENDER_ADDRESS_CONFIDENCE = 0.95;
const SENDER_DOMAIN_CONFIDENCE = 0.92;
const BULK_SIGNAL_CONFIDENCE = 0.88;
/** A designated system folder is a configured destination, not an inference. */
const SYSTEM_FOLDER_CONFIDENCE = 0.95;

function terminate(
  rule: RuleId,
  fields: Partial<PrefilterDecision> & { folderId: string | null },
): PrefilterDecision {
  return {
    rule,
    ruleName: RULE_NAME[rule],
    folderId: fields.folderId,
    folderConfidence: fields.folderConfidence ?? 0,
    categories: fields.categories ?? [],
    categoryConfidence: fields.categoryConfidence ?? 0,
    outcome: fields.outcome ?? null,
    routable: fields.routable ?? true,
  };
}

/**
 * Rules R3 through R6 still require action detection, which always runs
 * regardless of how routing terminated. Never skip action detection on a rule
 * shortcut; that is how the CEO's one-line reply gets buried.
 */
export function runPrefilter(input: PrefilterInput): PrefilterResult {
  // R1: shadow mode. Continue the cascade, force the outcome at commit.
  const inShadow =
    input.automationMode === 'shadow' &&
    input.shadowUntil !== null &&
    input.receivedAt !== null &&
    input.receivedAt.getTime() < input.shadowUntil.getTime();

  const result = (decision: PrefilterDecision | null): PrefilterResult => ({
    decision,
    forceShadowOutcome: inShadow,
  });

  // R2: outbound mail is never routed; it feeds the style corpus only.
  if (input.direction === 'outbound') {
    return result(
      terminate('R2', { folderId: null, outcome: 'suppressed', routable: false }),
    );
  }

  // R3: thread affinity. Threads belong together; never split a conversation.
  if (input.threadAffinity) {
    return result(
      terminate('R3', {
        folderId: input.threadAffinity.folderId,
        folderConfidence: input.threadAffinity.tied
          ? THREAD_AFFINITY_TIED_CONFIDENCE
          : THREAD_AFFINITY_CONFIDENCE,
      }),
    );
  }

  // R4: sender address purity.
  if (
    input.addressPurity &&
    input.addressPurity.n >= SENDER_RULE_MIN_N &&
    input.addressPurity.purity >= SENDER_RULE_MIN_PURITY
  ) {
    return result(
      terminate('R4', {
        folderId: input.addressPurity.folderId,
        folderConfidence: SENDER_ADDRESS_CONFIDENCE,
      }),
    );
  }

  // R5: sender domain purity.
  if (
    input.domainPurity &&
    input.domainPurity.n >= SENDER_RULE_MIN_N &&
    input.domainPurity.purity >= SENDER_RULE_MIN_PURITY
  ) {
    return result(
      terminate('R5', {
        folderId: input.domainPurity.folderId,
        folderConfidence: SENDER_DOMAIN_CONFIDENCE,
      }),
    );
  }

  // R6: bulk or automated mail matching a folder's declared inclusion signals.
  if (
    (input.messageClass === 'bulk' || input.messageClass === 'automated') &&
    input.bulkSignalFolderId
  ) {
    return result(
      terminate('R6', {
        folderId: input.bulkSignalFolderId,
        folderConfidence: BULK_SIGNAL_CONFIDENCE,
      }),
    );
  }

  // R7: calendar and system mail.
  if (input.messageClass === 'calendar' || input.messageClass === 'system') {
    return result(
      input.systemFolderId
        ? terminate('R7', {
            folderId: input.systemFolderId,
            folderConfidence: SYSTEM_FOLDER_CONFIDENCE,
          })
        : terminate('R7', { folderId: null, outcome: 'suppressed' }),
    );
  }

  // R8: non-English mail is surfaced for review rather than mishandled.
  if (input.language !== null && input.language !== 'en') {
    return result(terminate('R8', { folderId: null, outcome: 'review' }));
  }

  // R9: an identical body from the same sender, already classified this week.
  if (input.duplicateOf && input.duplicateOf.ageDays <= DUPLICATE_WINDOW_DAYS) {
    return result(
      terminate('R9', {
        folderId: input.duplicateOf.folderId,
        folderConfidence: input.duplicateOf.folderConfidence,
        categories: input.duplicateOf.categories,
        categoryConfidence: input.duplicateOf.categoryConfidence,
      }),
    );
  }

  return result(null);
}
