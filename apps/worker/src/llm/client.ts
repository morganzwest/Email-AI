/**
 * Manifest section 9.5. The only place the Anthropic SDK is imported.
 *
 * Responsibilities held here rather than at call sites: the daily token budget,
 * the llm_call_log row, the usage counter, and parsing the tool-use block with
 * the caller's schema. This client never returns raw text.
 */
import Anthropic from '@anthropic-ai/sdk';
import { AppError, type LlmClient, type LlmRequest, type Usage } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('llm/client');

/**
 * Dollars per million tokens, for the cost column on llm_call_log. Rates as of
 * August 2026; verify before committing to a price point. Cached reads bill at
 * 10 percent of base input, cache writes at 125 percent.
 */
const RATES: Readonly<Record<string, { input: number; output: number }>> = {
  'claude-haiku-4-5-20251001': { input: 1, output: 5 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-opus-5': { input: 5, output: 25 },
};

const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

function estimateCostUsd(model: string, usage: Usage): number {
  const rate = RATES[model];
  if (!rate) return 0;
  const perToken = rate.input / 1_000_000;
  return (
    usage.inputTokens * perToken +
    usage.cachedReadTokens * perToken * CACHE_READ_MULTIPLIER +
    usage.cachedWriteTokens * perToken * CACHE_WRITE_MULTIPLIER +
    (usage.outputTokens * rate.output) / 1_000_000
  );
}

async function assertBudget(mailboxId: string): Promise<void> {
  const [row] = await sql<{ value: string }[]>`
    select value from usage_counter
     where mailbox_id = ${mailboxId}::uuid and day = current_date and metric = 'tokens'`;
  const spent = Number(row?.value ?? 0);
  if (spent >= env.DAILY_TOKEN_BUDGET_PER_MAILBOX) {
    throw new AppError('LLM_BUDGET_EXCEEDED', 'Daily token budget exhausted for this mailbox', {
      mailbox_id: mailboxId,
      spent,
      budget: env.DAILY_TOKEN_BUDGET_PER_MAILBOX,
    });
  }
}

export function createLlmClient(anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })): LlmClient {
  return {
    async call<T>(req: LlmRequest<T>): Promise<{ value: T; usage: Usage }> {
      await assertBudget(req.mailboxId);

      const started = Date.now();
      let usage: Usage = {
        inputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: 0,
        durationMs: 0,
      };
      let errorCode: string | null = null;

      try {
        const response = await anthropic.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          temperature: req.temperature,
          system: req.system.map((block) => ({
            type: 'text' as const,
            text: block.text,
            ...(block.cache ? { cache_control: { type: 'ephemeral' as const } } : {}),
          })),
          messages: [{ role: 'user', content: req.user }],
          tools: [
            {
              name: req.tool.name,
              description: req.tool.description,
              // The Anthropic SDK types this as its own JSON-Schema shape; our
              // tool definitions carry the same structure as an opaque record.
              input_schema: req.tool.input_schema as Anthropic.Tool['input_schema'],
            },
          ],
          tool_choice: { type: 'tool', name: req.tool.name },
        });

        usage = {
          inputTokens: response.usage.input_tokens,
          cachedReadTokens: response.usage.cache_read_input_tokens ?? 0,
          cachedWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
          outputTokens: response.usage.output_tokens,
          durationMs: Date.now() - started,
        };

        const block = response.content.find((c) => c.type === 'tool_use');
        if (!block || block.type !== 'tool_use') {
          errorCode = 'LLM_INVALID_OUTPUT';
          throw new AppError(
            'LLM_INVALID_OUTPUT',
            'Model did not call the required tool',
            { mailbox_id: req.mailboxId, purpose: req.purpose, model: req.model },
            true,
          );
        }

        const parsed = req.schema.safeParse(block.input);
        if (!parsed.success) {
          errorCode = 'LLM_INVALID_OUTPUT';
          throw new AppError(
            'LLM_INVALID_OUTPUT',
            'Tool output failed schema validation',
            {
              mailbox_id: req.mailboxId,
              purpose: req.purpose,
              issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`),
            },
            true,
          );
        }
        return { value: parsed.data, usage };
      } catch (e) {
        if (errorCode === null) {
          errorCode = AppError.is(e) ? e.code : 'LLM_INVALID_OUTPUT';
          usage = { ...usage, durationMs: Date.now() - started };
        }
        throw e;
      } finally {
        const billedTokens =
          usage.inputTokens + usage.cachedReadTokens + usage.cachedWriteTokens + usage.outputTokens;
        await sql
          .begin(async (tx) => {
            await tx`
              insert into llm_call_log
                (mailbox_id, correlation_id, purpose, model, prompt_version, input_tokens,
                 cached_read_tokens, cached_write_tokens, output_tokens, cost_usd, duration_ms, ok, error_code)
              values (${req.mailboxId}::uuid, ${req.correlationId}, ${req.purpose}, ${req.model},
                      ${req.promptVersion}, ${usage.inputTokens}, ${usage.cachedReadTokens},
                      ${usage.cachedWriteTokens}, ${usage.outputTokens},
                      ${estimateCostUsd(req.model, usage)}, ${usage.durationMs},
                      ${errorCode === null}, ${errorCode})`;
            if (billedTokens > 0) {
              await tx`select bump_usage_counter(${req.mailboxId}::uuid, 'tokens', ${billedTokens})`;
            }
          })
          .catch((e: unknown) => {
            log.warn({ mailbox_id: req.mailboxId, err: String(e) }, 'llm_call_log write failed');
          });
      }
    },
  };
}

export const llm = createLlmClient();
