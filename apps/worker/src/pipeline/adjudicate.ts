/**
 * Stage 3, manifest sections 8.6 and 9.1. LLM adjudication over the stage-2
 * candidates only, never the full taxonomy.
 *
 * Post-validation is not optional: a model that returns a folder it invented
 * gets logged and discarded, not created.
 */
import {
  AppError,
  CONF_REVIEW_FLOOR,
  ESCALATE_BODY_TOKENS,
  ESCALATE_THREAD_DEPTH,
  UNRESOLVED_FOLDER_PATH,
  type LlmClient,
  type RoutingOutput,
} from '@mailtriage/contracts';
import { env } from '../env.ts';
import { routerPrompt, type RouterInput } from '../llm/prompts/router.v1.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('pipeline/adjudicate');

/** Manifest 9.1 post-validation: a deadline further out than this is a hallucination. */
const MAX_DEADLINE_DAYS = 400;

export interface AdjudicationContext {
  readonly mailboxId: string;
  readonly correlationId: string;
  readonly bodyTokens: number;
  readonly threadDepth: number;
  /** Category names that exist in this mailbox. Anything else is discarded. */
  readonly knownCategories: ReadonlySet<string>;
  readonly candidatePaths: ReadonlySet<string>;
  readonly now: Date;
}

export interface AdjudicationResult {
  readonly output: RoutingOutput;
  readonly model: string;
  readonly promptVersion: string;
  readonly escalated: boolean;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly latencyMs: number;
}

export class RouterValidationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Router output rejected: ${reason}`);
    this.name = 'RouterValidationError';
    this.reason = reason;
  }
}

/**
 * Validates the model's output against the live mailbox state and returns a
 * cleaned copy. Unknown categories are dropped rather than failing the whole
 * decision; an unknown folder path is fatal, since acting on it would file mail
 * into a folder that does not exist.
 */
export function validateRoutingOutput(
  output: RoutingOutput,
  ctx: AdjudicationContext,
): RoutingOutput {
  if (output.folder_path !== UNRESOLVED_FOLDER_PATH && !ctx.candidatePaths.has(output.folder_path)) {
    throw new RouterValidationError(`folder_path not in candidate list`);
  }

  const categories = output.categories.filter((c) => ctx.knownCategories.has(c));

  let deadline = output.deadline_on;
  if (deadline) {
    const parsed = Date.parse(`${deadline}T00:00:00Z`);
    const horizon = ctx.now.getTime() + MAX_DEADLINE_DAYS * 24 * 3_600_000;
    if (Number.isNaN(parsed) || parsed > horizon) deadline = undefined;
  }

  return {
    ...output,
    categories,
    ...(deadline === undefined ? { deadline_on: undefined } : { deadline_on: deadline }),
  };
}

/** Manifest 8.6. Escalate at most once per message. */
function shouldEscalate(
  ctx: AdjudicationContext,
  first: { output: RoutingOutput | null; invalid: boolean },
): boolean {
  if (first.invalid) return true;
  if (ctx.bodyTokens > ESCALATE_BODY_TOKENS) return true;
  if (ctx.threadDepth > ESCALATE_THREAD_DEPTH) return true;
  if (first.output && first.output.folder_confidence < CONF_REVIEW_FLOOR) return true;
  return false;
}

export async function adjudicate(
  llm: LlmClient,
  input: RouterInput,
  ctx: AdjudicationContext,
): Promise<AdjudicationResult> {
  const request = (model: string) => ({
    purpose: 'route' as const,
    model,
    promptVersion: routerPrompt.version,
    system: routerPrompt.system(input),
    user: routerPrompt.buildUser(input),
    tool: routerPrompt.tool,
    schema: routerPrompt.schema,
    maxTokens: routerPrompt.maxTokens,
    temperature: routerPrompt.temperature,
    mailboxId: ctx.mailboxId,
    correlationId: ctx.correlationId,
  });

  let firstOutput: RoutingOutput | null = null;
  let firstInvalid = false;
  let firstUsage = { input: 0, cached: 0, output: 0, latency: 0 };

  try {
    const { value, usage } = await llm.call(request(env.MODEL_CLASSIFY));
    firstUsage = {
      input: usage.inputTokens,
      cached: usage.cachedReadTokens,
      output: usage.outputTokens,
      latency: usage.durationMs,
    };
    firstOutput = validateRoutingOutput(value, ctx);
  } catch (e) {
    if (e instanceof RouterValidationError || (AppError.is(e) && e.code === 'LLM_INVALID_OUTPUT')) {
      firstInvalid = true;
      log.warn(
        { mailbox_id: ctx.mailboxId, correlation_id: ctx.correlationId, reason: String(e) },
        'router output rejected, escalating',
      );
    } else {
      throw e;
    }
  }

  if (!shouldEscalate(ctx, { output: firstOutput, invalid: firstInvalid })) {
    if (!firstOutput) {
      throw new AppError('LLM_INVALID_OUTPUT', 'Router produced no usable output', {
        mailbox_id: ctx.mailboxId,
      });
    }
    return {
      output: firstOutput,
      model: env.MODEL_CLASSIFY,
      promptVersion: routerPrompt.version,
      escalated: false,
      inputTokens: firstUsage.input,
      cachedTokens: firstUsage.cached,
      outputTokens: firstUsage.output,
      latencyMs: firstUsage.latency,
    };
  }

  // Escalation, once only. If this also fails validation the caller records
  // outcome 'failed' and leaves the message untouched (manifest 8.6).
  const { value, usage } = await llm.call(request(env.MODEL_ESCALATE));
  const output = validateRoutingOutput(value, ctx);
  return {
    output,
    model: env.MODEL_ESCALATE,
    promptVersion: routerPrompt.version,
    escalated: true,
    inputTokens: firstUsage.input + usage.inputTokens,
    cachedTokens: firstUsage.cached + usage.cachedReadTokens,
    outputTokens: firstUsage.output + usage.outputTokens,
    latencyMs: firstUsage.latency + usage.durationMs,
  };
}
