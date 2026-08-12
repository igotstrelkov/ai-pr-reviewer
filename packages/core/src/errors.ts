/**
 * Core operations never throw raw/unknown errors across the package boundary.
 * Every failure is an `OperationError` carrying a stable machine-readable code,
 * so adapters can map it to their own failure convention (MCP `isError: true`,
 * CLI exit code, HTTP status) without string-matching messages.
 *
 * `retryable` exists for the agent loop (PRD 6.3, tool-failure handling): the
 * orchestrator can surface it to the model so it can reason about whether to
 * retry the same call, route around it, or give up.
 */

export const OPERATION_ERROR_CODES = [
  'invalid_input',
  'not_found',
  'unauthorized',
  'rate_limited',
  'upstream_error',
  'internal_error',
] as const;

export type OperationErrorCode = (typeof OPERATION_ERROR_CODES)[number];

/** Wire shape handed to adapters (and, via them, to the model). */
export interface StructuredError {
  error: {
    code: OperationErrorCode;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
}

export interface OperationErrorOptions {
  retryable?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

const DEFAULT_RETRYABLE: Record<OperationErrorCode, boolean> = {
  invalid_input: false,
  not_found: false,
  unauthorized: false,
  rate_limited: true,
  upstream_error: true,
  internal_error: false,
};

export class OperationError extends Error {
  override readonly name = 'OperationError';
  readonly code: OperationErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: OperationErrorCode, message: string, options: OperationErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[code];
    this.details = options.details;
  }

  /**
   * The representation an adapter returns to the model. Deliberately excludes
   * `cause` and stack traces: those go to logs and OTel spans, not into the
   * context window, where they would burn tokens and can leak internals.
   */
  toStructured(): StructuredError {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function isOperationError(value: unknown): value is OperationError {
  return value instanceof OperationError;
}

/**
 * Last-resort funnel so an adapter can call `toOperationError(e).toStructured()`
 * on anything caught, and never leak an unhandled crash (PRD 6.1).
 */
export function toOperationError(value: unknown): OperationError {
  if (isOperationError(value)) return value;
  const message = value instanceof Error ? value.message : String(value);
  return new OperationError('internal_error', message, { cause: value });
}
