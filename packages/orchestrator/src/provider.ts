/**
 * The provider seam. This file has zero dependency on `ai`, OpenRouter, or
 * any other model SDK — that is the point. A provider implementation (e.g.
 * `providers/openrouter.ts`) is the complete mapping between whatever its
 * underlying SDK wants and these types; nothing SDK-specific may leak past
 * `LLMProvider.generate()` into the orchestrator loop that calls it. A
 * second provider (milestone 4) built on a different SDK — or none at all —
 * plugs into the same interface without this file changing.
 */

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** A tool call the model requested, to be executed by the orchestrator. */
export interface ToolCall {
  id: string;
  name: string;
  /** Already-parsed arguments (JSON value), not a raw string to re-parse. */
  input: unknown;
}

/** The result of executing a tool call, fed back to the model as a `tool` message. */
export interface ToolResult {
  toolCallId: string;
  toolName: string;
  /** True when the tool call failed — mirrors MCP's `isError` convention. */
  isError: boolean;
  /** JSON value on success, or a human-readable error message when `isError`. */
  output: unknown;
}

export interface Message {
  role: MessageRole;
  /** Present on 'system' | 'user' | 'assistant' messages. */
  content?: string;
  /** Present on 'assistant' messages that requested tool calls. */
  toolCalls?: ToolCall[];
  /** Present on 'tool' messages: the result being reported back. */
  toolResult?: ToolResult;
}

/**
 * A tool made available to the model. `inputSchema` is opaque JSON Schema —
 * as advertised by an MCP server's `tools/list`, which the MCP SDK already
 * derived from core's Zod schemas. This package must not hand-write JSON
 * Schema or re-derive it from Zod a second time.
 */
export interface ToolSpec {
  name: string;
  description?: string;
  inputSchema: unknown;
}

export type StopReason = 'stop' | 'tool_calls' | 'max_tokens' | 'error' | 'other';

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface GenerateRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
  signal?: AbortSignal;
}

export interface GenerateResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  model: string;
  usage?: TokenUsage;
}

export interface LLMProvider {
  generate(req: GenerateRequest): Promise<GenerateResponse>;
}

/**
 * Normalised shape for a failed `generate()` call — the model-call-layer
 * counterpart to core's `OperationError` (same `retryable` idea, so the loop
 * or CLI could one day react to this the same way it already reacts to a
 * tool's `isError` outcome). Nothing in the loop constructs or catches this
 * today; `runReview()` still just lets a rejected `generate()` promise
 * propagate, same as before this type existed. This only gives that
 * rejection a stable, inspectable shape instead of an arbitrary SDK error.
 */
export type ProviderErrorCode = 'rate_limited' | 'context_length_exceeded' | 'transport_error' | 'other';

export interface ProviderErrorOptions {
  retryable?: boolean;
  cause?: unknown;
}

const DEFAULT_PROVIDER_RETRYABLE: Record<ProviderErrorCode, boolean> = {
  rate_limited: true,
  context_length_exceeded: false,
  transport_error: true,
  other: false,
};

export class ProviderError extends Error {
  override readonly name = 'ProviderError';
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;

  constructor(code: ProviderErrorCode, message: string, options: ProviderErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.retryable = options.retryable ?? DEFAULT_PROVIDER_RETRYABLE[code];
  }
}
