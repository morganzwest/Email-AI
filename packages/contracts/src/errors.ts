/** Manifest section 3.2. The only error type thrown across a boundary. */

export type AppErrorCode =
  | 'GRAPH_THROTTLED'
  | 'GRAPH_AUTH_FAILED'
  | 'GRAPH_NOT_FOUND'
  | 'GRAPH_INVALID_ID'
  | 'MAILBOX_DISCONNECTED'
  | 'LLM_INVALID_OUTPUT'
  | 'LLM_BUDGET_EXCEEDED'
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CONFLICT';

export class AppError extends Error {
  // Declared fields rather than constructor parameter properties: both apps run
  // from TypeScript source under Node's type stripping, which erases types but
  // does not synthesise assignments.
  readonly code: AppErrorCode;
  readonly context: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(
    code: AppErrorCode,
    message: string,
    context: Record<string, unknown> = {},
    retryable = false,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.context = context;
    this.retryable = retryable;
  }

  /**
   * Seconds graphile-worker should wait before the next attempt, when the error
   * carries one. GRAPH_THROTTLED overrides the per-task backoff table (manifest 6.2).
   */
  get retryAfterSeconds(): number | null {
    const v = this.context['retry_after_s'];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  static is(e: unknown): e is AppError {
    return e instanceof AppError;
  }
}
