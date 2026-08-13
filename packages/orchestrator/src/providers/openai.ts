import OpenAI, {
  APIConnectionError,
  APIError,
  BadRequestError,
  InternalServerError,
  RateLimitError,
} from 'openai';
import { ProviderError } from '../provider.js';
import type {
  GenerateRequest,
  GenerateResponse,
  LLMProvider,
  Message,
  StopReason,
  ToolCall,
  ToolSpec,
} from '../provider.js';

export interface OpenAIProviderConfig {
  /** Read by the caller from its own context (e.g. OPENAI_API_KEY) — never read from process.env here. */
  apiKey: string;
  model: string;
  /** Injection seam for tests, mirroring core's GitHubClientConfig.fetchImpl and providers/openrouter.ts. */
  fetchImpl?: typeof fetch;
  /** Passthrough to the SDK's own retry/backoff (default: its built-in 2). Tests set 0 to stay fast and deterministic on error-path fixtures. */
  maxRetries?: number;
}

/**
 * The complete mapping between the native OpenAI Chat Completions API and
 * this project's provider-agnostic types. Nothing OpenAI-specific
 * (ChatCompletionMessageParam, tool_calls, finish_reason, ...) is visible
 * past `generate()`. Unlike `providers/openrouter.ts` (which goes through
 * the `ai` SDK's own normalisation layer), this file talks to the `openai`
 * SDK directly, so every mapping below — including strict-mode JSON Schema
 * massaging and error normalisation — is this project's own responsibility.
 */
export function createOpenAIProvider(config: OpenAIProviderConfig): LLMProvider {
  const client = new OpenAI({
    apiKey: config.apiKey,
    ...(config.fetchImpl ? { fetch: config.fetchImpl } : {}),
    ...(config.maxRetries !== undefined ? { maxRetries: config.maxRetries } : {}),
  });

  return {
    async generate(req: GenerateRequest): Promise<GenerateResponse> {
      let response: OpenAI.ChatCompletion;
      try {
        response = await client.chat.completions.create(
          {
            model: config.model,
            messages: toOpenAIMessages(req.system, req.messages),
            tools: toOpenAITools(req.tools),
            max_completion_tokens: req.maxTokens,
          },
          req.signal ? { signal: req.signal } : undefined,
        );
      } catch (err) {
        throw toProviderError(err);
      }

      const choice = response.choices[0];
      if (!choice) {
        throw new ProviderError('other', 'OpenAI response contained no choices.');
      }

      return {
        text: choice.message.content ?? '',
        toolCalls: decodeToolCalls(choice.message.tool_calls),
        stopReason: toStopReason(choice.finish_reason),
        model: response.model,
        usage: response.usage
          ? { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens }
          : undefined,
      };
    },
  };
}

function toOpenAIMessages(system: string, messages: Message[]): OpenAI.ChatCompletionMessageParam[] {
  return [{ role: 'system', content: system }, ...messages.map(toOpenAIMessage)];
}

function toOpenAIMessage(message: Message): OpenAI.ChatCompletionMessageParam {
  switch (message.role) {
    case 'system':
      return { role: 'system', content: message.content ?? '' };
    case 'user':
      return { role: 'user', content: message.content ?? '' };
    case 'assistant':
      return {
        role: 'assistant',
        ...(message.content ? { content: message.content } : {}),
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map(
                (call): OpenAI.ChatCompletionMessageFunctionToolCall => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.input) },
                }),
              ),
            }
          : {}),
      };
    case 'tool': {
      const result = message.toolResult;
      if (!result) throw new Error('A tool-role message must carry a toolResult');
      // No AI-SDK-style {type, value} wrapper needed: every error output
      // already carries `{ error: { code, message, retryable } }` (see
      // core's OperationError.toStructured() and run.ts's repo-pin
      // rejection), so the JSON shape itself signals failure to the model.
      return { role: 'tool', tool_call_id: result.toolCallId, content: JSON.stringify(result.output) };
    }
  }
}

/**
 * Wraps each MCP-derived JSON Schema for OpenAI's strict function-calling
 * mode: every property must be listed in `required` and every object must
 * set `additionalProperties: false`. Our core schemas have genuinely
 * optional properties (e.g. `patch?`), so a property that was NOT in the
 * schema's original `required` array is widened to also accept `null` —
 * OpenAI's documented mechanism for "optional" under strict mode — and only
 * then added to `required`. This massaging is intentionally local to this
 * file; the shared tool-spec derivation (mcp-tool-caller.ts) must keep
 * passing MCP's JSON Schema through unmodified so other providers aren't
 * affected.
 */
function toOpenAITools(specs: ToolSpec[]): OpenAI.ChatCompletionTool[] {
  return specs.map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      ...(spec.description ? { description: spec.description } : {}),
      parameters: strictifySchema(spec.inputSchema) as Record<string, unknown>,
      strict: true,
    },
  }));
}

function strictifySchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictifySchema);
  if (schema === null || typeof schema !== 'object') return schema;

  const node = { ...(schema as Record<string, unknown>) };

  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(node[key])) node[key] = (node[key] as unknown[]).map(strictifySchema);
  }
  if (node['items'] !== undefined) node['items'] = strictifySchema(node['items']);
  for (const key of ['$defs', 'definitions'] as const) {
    if (node[key] !== null && typeof node[key] === 'object') {
      node[key] = Object.fromEntries(
        Object.entries(node[key] as Record<string, unknown>).map(([k, v]) => [k, strictifySchema(v)]),
      );
    }
  }

  const properties = node['properties'];
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    const originalRequired = new Set(Array.isArray(node['required']) ? (node['required'] as string[]) : []);
    const strictProperties: Record<string, unknown> = {};
    for (const [propName, propSchema] of Object.entries(properties as Record<string, unknown>)) {
      const converted = strictifySchema(propSchema);
      strictProperties[propName] = originalRequired.has(propName) ? converted : makeNullable(converted);
    }
    node['properties'] = strictProperties;
    node['required'] = Object.keys(strictProperties);
    node['additionalProperties'] = false;
  }

  return node;
}

/** Widens a JSON Schema node to also accept `null`, preserving its other constraints. */
function makeNullable(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return { anyOf: [schema, { type: 'null' }] };
  }
  const node = schema as Record<string, unknown>;
  if (node['$ref'] !== undefined || node['anyOf'] !== undefined || node['oneOf'] !== undefined) {
    return { anyOf: [node, { type: 'null' }] };
  }

  const widened = { ...node };
  if (typeof widened['type'] === 'string') {
    widened['type'] = [widened['type'], 'null'];
  } else if (Array.isArray(widened['type'])) {
    widened['type'] = (widened['type'] as unknown[]).includes('null')
      ? widened['type']
      : [...(widened['type'] as unknown[]), 'null'];
  } else {
    return { anyOf: [node, { type: 'null' }] };
  }
  if (Array.isArray(widened['enum']) && !(widened['enum'] as unknown[]).includes(null)) {
    widened['enum'] = [...(widened['enum'] as unknown[]), null];
  }
  return widened;
}

function decodeToolCalls(rawCalls: OpenAI.ChatCompletionMessageToolCall[] | undefined): ToolCall[] {
  if (!rawCalls) return [];
  return rawCalls
    .filter((call): call is OpenAI.ChatCompletionMessageFunctionToolCall => call.type === 'function')
    .map((call) => ({ id: call.id, name: call.function.name, input: parseStrictArguments(call.function.arguments) }));
}

/**
 * `function.arguments` is a JSON *string* (unlike Anthropic's already-parsed
 * `input`), so this is the one place in the project that parses model-
 * supplied tool arguments. A `null` in the parsed object is strict mode's
 * stand-in for "this optional field was not provided" (see
 * `toOpenAITools`/`makeNullable`) — stripped back out here so the result
 * matches what core's `.optional()` Zod schemas expect (`undefined`/absent,
 * not `null`) before it ever reaches `ToolCall.input`.
 */
function parseStrictArguments(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProviderError(
      'other',
      `OpenAI returned invalid JSON tool-call arguments: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return stripNulls(parsed);
}

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null) continue;
      result[key] = stripNulls(v);
    }
    return result;
  }
  return value;
}

function toStopReason(finishReason: OpenAI.ChatCompletion.Choice['finish_reason']): StopReason {
  switch (finishReason) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
      return 'tool_calls';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
    case 'function_call':
      return 'other';
    default:
      return 'other';
  }
}

/**
 * Maps the `openai` SDK's typed error classes onto the shared `ProviderError`
 * vocabulary, preserving retryability per the SDK's own retry classification
 * (connection errors, 429s, and >=500s are retried by the SDK's defaults;
 * 400s are not). `context_length_exceeded` is OpenAI's own error `code` on a
 * 400 `BadRequestError`, distinguished from other bad requests so callers
 * can tell "the conversation is too big" apart from "malformed input".
 */
function toProviderError(err: unknown): ProviderError {
  if (err instanceof RateLimitError) {
    return new ProviderError('rate_limited', err.message, { cause: err });
  }
  if (err instanceof BadRequestError) {
    if (err.code === 'context_length_exceeded') {
      return new ProviderError('context_length_exceeded', err.message, { cause: err });
    }
    return new ProviderError('other', err.message, { cause: err });
  }
  if (err instanceof APIConnectionError || err instanceof InternalServerError) {
    return new ProviderError('transport_error', err.message, { cause: err });
  }
  if (err instanceof APIError) {
    return new ProviderError('other', err.message, { cause: err });
  }
  return new ProviderError('other', err instanceof Error ? err.message : String(err), { cause: err });
}
