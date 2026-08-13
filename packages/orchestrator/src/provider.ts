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
