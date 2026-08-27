/**
 * Manifest section 8, the four-stage cascade. Stage 1 rules, stage 2 vectors,
 * stage 3 the model, then a decision row and a commit job.
 *
 * Action detection always runs, regardless of how routing terminated.
 */
import {
  DUPLICATE_WINDOW_DAYS,
  UNRESOLVED_FOLDER_PATH,
  jobKey,
  type ActionType,
  type RoutingOutcome,
  type TaskPayload,
  type TerminatingStage,
  type Urgency,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { getMailbox } from '../db/queries/mailbox.ts';
import { getFolderByPath, senderPurity } from '../db/queries/folder.ts';
import { getMessage, threadFolders } from '../db/queries/message.ts';
import { priorDecisionForDuplicate, recordDecision, upsertActionItem } from '../db/queries/decision.ts';
import { llm } from '../llm/client.ts';
import { buildTaxonomyDigest } from '../llm/taxonomy-digest.ts';
import { adjudicate, RouterValidationError } from '../pipeline/adjudicate.ts';
import { finalFolderConfidence } from '../pipeline/confidence.ts';
import { isNonHumanClass } from '../pipeline/message-class.ts';
import { runPrefilter, type PrefilterInput } from '../pipeline/prefilter.ts';
import { retrieve } from '../pipeline/retrieve.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

interface EmbeddingRow {
  embedding: string;
}

function parseVector(literal: string): number[] {
  return literal
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map(Number);
}

async function gatherPrefilterInput(
  mailboxId: string,
  message: Awaited<ReturnType<typeof getMessage>>,
  mailbox: NonNullable<Awaited<ReturnType<typeof getMailbox>>>,
): Promise<PrefilterInput> {
  if (!message) throw new Error('gatherPrefilterInput called without a message');

  const thread = message.conversation_id
    ? await threadFolders(sql, mailboxId, message.conversation_id, message.id)
    : [];
  const first = thread[0];

  const [addressPurity, domainPurity] = await Promise.all([
    message.from_address ? senderPurity(sql, mailboxId, 'address', message.from_address) : null,
    message.from_domain ? senderPurity(sql, mailboxId, 'domain', message.from_domain) : null,
  ]);

  const bulkSignalFolder =
    message.from_domain && (message.message_class === 'bulk' || message.message_class === 'automated')
      ? await sql<{ id: string }[]>`
          select id from mail_folder
           where mailbox_id = ${mailboxId}::uuid and is_routing_target and not is_frozen
             and inclusion_signals::text ilike ${'%' + message.from_domain + '%'}
           limit 1`
      : [];

  const duplicate =
    message.body_hash && message.from_address
      ? await priorDecisionForDuplicate(sql, {
          mailboxId,
          bodyHash: message.body_hash,
          fromAddress: message.from_address,
          windowDays: DUPLICATE_WINDOW_DAYS,
        })
      : null;

  return {
    automationMode: mailbox.automation_mode,
    shadowUntil: mailbox.shadow_until,
    receivedAt: message.received_at,
    direction: message.direction,
    messageClass: message.message_class,
    language: message.language,
    threadAffinity: first ? { folderId: first.folderId, tied: thread.length > 1 } : null,
    addressPurity: addressPurity
      ? { folderId: addressPurity.folderId, n: addressPurity.n, purity: addressPurity.purity }
      : null,
    domainPurity: domainPurity
      ? { folderId: domainPurity.folderId, n: domainPurity.n, purity: domainPurity.purity }
      : null,
    bulkSignalFolderId: bulkSignalFolder[0]?.id ?? null,
    // No schema field designates a system folder in v1, so R7 always takes its
    // else branch: calendar and system mail is suppressed and left in place
    // rather than filed somewhere the user never chose (manifest 8.3, R7).
    systemFolderId: null,
    duplicateOf: duplicate,
  };
}

async function run(payload: TaskPayload<'classify-message'>, ctx: TaskContext): Promise<void> {
  const mailbox = await getMailbox(sql, payload.mailbox_id);
  const message = await getMessage(sql, payload.mailbox_id, payload.message_id);
  if (!mailbox || !message || message.is_deleted) {
    ctx.log.warn({ message_id: payload.message_id }, 'message or mailbox gone, skipping classify');
    return;
  }

  const prefilterInput = await gatherPrefilterInput(payload.mailbox_id, message, mailbox);
  const { decision: ruleDecision, forceShadowOutcome } = runPrefilter(prefilterInput);

  // Rule terminations still record a decision and still run action detection.
  if (ruleDecision && !ruleDecision.routable) {
    ctx.log.debug({ rule: ruleDecision.rule }, 'message is not routable, no decision recorded');
    return;
  }

  let stage: TerminatingStage = 'rule';
  let folderId = ruleDecision?.folderId ?? null;
  let folderConfidence = ruleDecision?.folderConfidence ?? 0;
  let categories: string[] = [...(ruleDecision?.categories ?? [])];
  let categoryConfidence = ruleDecision?.categoryConfidence ?? 0;
  let model: string | null = null;
  let promptVersion: string | null = null;
  let requiresAction = false;
  let actionType: ActionType | null = null;
  let actionSummary: string | null = null;
  let responseRequired = false;
  let urgency: Urgency | null = null;
  let deadlineOn: string | null = null;
  let reasoning: string | null = ruleDecision ? `rule ${ruleDecision.rule}` : null;
  let vectorTopFolderId: string | null = null;
  let vectorTopScore: number | null = null;
  let vectorMargin: number | null = null;
  let agreement: boolean | null = null;
  let inputTokens: number | null = null;
  let cachedTokens: number | null = null;
  let outputTokens: number | null = null;
  let latencyMs: number | null = null;
  let outcome: RoutingOutcome = 'pending';

  const needsModel =
    ruleDecision === null ||
    // A rule fixed the folder but action detection has not run yet, and rules
    // R3 to R6 explicitly still require it.
    (['R3', 'R4', 'R5', 'R6'].includes(ruleDecision.rule) && !isNonHumanClass(message.message_class));

  if (ruleDecision?.outcome) outcome = ruleDecision.outcome;

  if (needsModel) {
    const [embeddingRow] = await sql<EmbeddingRow[]>`
      select embedding::text as embedding from message_embedding
       where mailbox_id = ${payload.mailbox_id}::uuid and message_id = ${payload.message_id}::uuid`;

    if (!embeddingRow) {
      ctx.log.warn({ message_id: payload.message_id }, 'no embedding yet, deferring classify');
      throw Object.assign(new Error('embedding not ready'), { retryable: true });
    }

    const retrieval = await retrieve(sql, {
      mailboxId: payload.mailbox_id,
      messageId: payload.message_id,
      conversationId: message.conversation_id,
      embedding: parseVector(embeddingRow.embedding),
    });
    vectorTopFolderId = retrieval.candidates[0]?.id ?? null;
    vectorTopScore = retrieval.topScore;
    vectorMargin = retrieval.margin;

    // Stage 2 shortcut, but only when no rule has already fixed the folder.
    if (!ruleDecision && retrieval.shortcut) {
      stage = 'vector';
      folderId = retrieval.shortcut.folderId;
      folderConfidence = retrieval.shortcut.confidence;
      agreement = true;
      reasoning = 'vector shortcut: unambiguous nearest folder';
    } else {
      stage = 'llm';
      const categoryRows = await sql<{ display_name: string }[]>`
        select display_name from outlook_category
         where mailbox_id = ${payload.mailbox_id}::uuid and is_assignable`;
      const knownCategories = new Set(categoryRows.map((c) => c.display_name));
      const candidatePaths = new Set(retrieval.candidates.map((c) => c.path));

      try {
        const result = await adjudicate(
          llm,
          {
            taxonomyDigest: await buildTaxonomyDigest(sql, payload.mailbox_id),
            candidates: retrieval.candidates.map((c) => ({
              path: c.path,
              score: c.score,
              purpose: c.purpose,
              inclusionSignals: c.inclusionSignals,
              exclusionSignals: c.exclusionSignals,
            })),
            neighbours: retrieval.neighbours.map((n) => ({
              subject: n.subject,
              fromAddress: n.fromAddress,
              folderPath: n.folderPath,
              categories: n.categories,
              score: n.score,
            })),
            ownerAddress: mailbox.upn,
            localNow: new Date().toLocaleString('en-GB', { timeZone: mailbox.timezone }),
            ownerInTo: message.user_in_to,
            otherRecipientCount: Math.max(0, message.recipient_count - 1),
            threadDepth: message.conversation_depth ?? 1,
            fromName: message.from_name,
            fromAddress: message.from_address,
            toSummary: `${message.to_addresses.length} recipient(s)`,
            ccSummary: `${message.cc_addresses.length} recipient(s)`,
            receivedLocal: (message.received_at ?? new Date()).toLocaleString('en-GB', {
              timeZone: mailbox.timezone,
            }),
            subject: message.subject,
            bodyText: message.body_text ?? '',
            metadataOnly: message.language !== null && message.language !== 'en',
          },
          {
            mailboxId: payload.mailbox_id,
            correlationId: payload.correlation_id,
            bodyTokens: message.body_tokens ?? 0,
            threadDepth: message.conversation_depth ?? 1,
            knownCategories,
            candidatePaths,
            now: new Date(),
          },
        );

        model = result.model;
        promptVersion = result.promptVersion;
        if (result.escalated) stage = 'escalation';
        inputTokens = result.inputTokens;
        cachedTokens = result.cachedTokens;
        outputTokens = result.outputTokens;
        latencyMs = result.latencyMs;

        const output = result.output;
        requiresAction = output.requires_action;
        actionType = output.action_type ?? null;
        actionSummary = output.action_summary ?? null;
        responseRequired = output.response_required;
        urgency = output.urgency;
        deadlineOn = output.deadline_on ?? null;
        reasoning = output.reasoning;

        // A rule that already fixed the folder keeps it: thread affinity and
        // sender purity beat the model's content read (manifest 8.3).
        if (!ruleDecision) {
          if (output.folder_path === UNRESOLVED_FOLDER_PATH) {
            folderId = null;
            folderConfidence = 0;
            outcome = 'review';
          } else {
            const folder = await getFolderByPath(sql, payload.mailbox_id, output.folder_path);
            folderId = folder?.id ?? null;
            const purity = folder
              ? await senderPurity(
                  sql,
                  payload.mailbox_id,
                  'address',
                  message.from_address ?? '',
                ).catch(() => null)
              : null;
            const combined = finalFolderConfidence({
              llmConfidence: output.folder_confidence,
              vectorTopFolderId,
              vectorTopScore: retrieval.topScore,
              chosenFolderId: folder?.id ?? '',
              senderPurityForChosen:
                purity && purity.folderId === folder?.id ? purity.purity : null,
              senderNForChosen: purity?.n ?? 0,
            });
            folderConfidence = combined.confidence;
            agreement = combined.agreement;
          }
        }

        categories = output.categories;
        categoryConfidence = output.category_confidence;
      } catch (e) {
        if (e instanceof RouterValidationError) {
          ctx.log.warn({ reason: e.reason }, 'escalated router output also invalid, leaving message');
          outcome = 'failed';
        } else {
          throw e;
        }
      }
    }
  }

  if (forceShadowOutcome) outcome = 'shadow';
  if (outcome === 'pending' && folderId === null) outcome = 'review';

  const decisionId = await recordDecision(sql, {
    mailboxId: payload.mailbox_id,
    messageId: payload.message_id,
    correlationId: payload.correlation_id,
    terminatingStage: stage,
    ruleFired: ruleDecision?.ruleName ?? null,
    model,
    promptVersion,
    proposedFolderId: folderId,
    folderConfidence,
    proposedCategories: categories,
    categoryConfidence,
    vectorTopFolderId,
    vectorTopScore,
    vectorMargin,
    agreement,
    requiresAction,
    actionType,
    actionSummary,
    responseRequired,
    urgency,
    deadlineOn,
    reasoning,
    inputTokens,
    cachedTokens,
    outputTokens,
    latencyMs,
    outcome,
  });

  // Action detection: bulk, automated, system and calendar mail never produces
  // a respond action, but everything else does when the model asked for one.
  if (requiresAction && actionSummary && !isNonHumanClass(message.message_class)) {
    await upsertActionItem(sql, {
      mailboxId: payload.mailbox_id,
      messageId: payload.message_id,
      conversationId: message.conversation_id,
      type: actionType ?? 'review',
      summary: actionSummary,
      dueOn: deadlineOn,
      urgency: urgency ?? 'normal',
    });
  }

  if (outcome === 'failed' || outcome === 'shadow' || outcome === 'suppressed') {
    ctx.log.info({ outcome, decision_id: decisionId }, 'classification recorded, nothing to commit');
    return;
  }

  await enqueue(ctx.helpers, 
    'commit-message',
    {
      mailbox_id: payload.mailbox_id,
      correlation_id: payload.correlation_id,
      message_id: payload.message_id,
      decision_id: decisionId,
    },
    { jobKey: jobKey.commitMessage(payload.message_id), jobKeyMode: 'preserve_run_at' },
  );

  if (
    mailbox.drafting_enabled &&
    requiresAction &&
    responseRequired &&
    !isNonHumanClass(message.message_class)
  ) {
    await enqueue(ctx.helpers, 
      'generate-draft',
      {
        mailbox_id: payload.mailbox_id,
        correlation_id: payload.correlation_id,
        message_id: payload.message_id,
      },
      { jobKey: jobKey.generateDraft(payload.message_id), jobKeyMode: 'preserve_run_at' },
    );
  }

  ctx.log.info(
    {
      decision_id: decisionId,
      stage,
      rule: ruleDecision?.ruleName ?? null,
      folder_confidence: folderConfidence,
      category_confidence: categoryConfidence,
      requires_action: requiresAction,
      outcome,
    },
    'message classified',
  );
}

export default defineTask('classify-message', run);
