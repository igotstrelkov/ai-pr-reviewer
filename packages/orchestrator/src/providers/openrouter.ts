import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { dynamicTool, generateText, jsonSchema, type ModelMessage, type ToolSet } from 'ai';
import type {
  GenerateRequest,
  GenerateResponse,
  LLMProvider,
  Message,
  StopReason,
  ToolCall,
  ToolSpec,
} from '../provider.js';

export interface OpenRouterProviderConfig {
  /** Read by the caller from its own context (e.g. OPENROUTER_API_KEY) — never read from process.env here. */
  apiKey: string;
  model: string;
  /** Injection seam for tests, mirroring core's GitHubClientConfig.fetchImpl. */
  fetchImpl?: typeof fetch;
}

/**
 * The complete mapping between the OpenRouter/AI-SDK surface and this
 * project's provider-agnostic types. Nothing in here (ModelMessage, Tool,
 * FinishReason, ...) is visible past `generate()`.
 */
export function createOpenRouterProvider(config: OpenRouterProviderConfig): LLMProvider {
  const provider = createOpenRouter({
    apiKey: config.apiKey,
    ...(config.fetchImpl ? { fetch: config.fetchImpl } : {}),
  });
  const model = provider(config.model);

  return {
    async generate(req: GenerateRequest): Promise<GenerateResponse> {
      const result = await generateText({
        model,
        system: req.system,
        messages: toModelMessages(req.messages),
        tools: toToolSet(req.tools),
        maxOutputTokens: req.maxTokens,
        ...(req.signal ? { abortSignal: req.signal } : {}),
      });

      return {
        text: result.text,
        toolCalls: result.toolCalls.map(
          (call): ToolCall => ({ id: call.toolCallId, name: call.toolName, input: call.input }),
        ),
        stopReason: toStopReason(result.finishReason),
        model: result.response.modelId,
        usage: {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        },
      };
    },
  };
}

function toModelMessages(messages: Message[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    switch (message.role) {
      case 'system':
        return { role: 'system', content: message.content ?? '' };
      case 'user':
        return { role: 'user', content: message.content ?? '' };
      case 'assistant':
        return {
          role: 'assistant',
          content: [
            ...(message.content ? [{ type: 'text' as const, text: message.content }] : []),
            ...(message.toolCalls ?? []).map((call) => ({
              type: 'tool-call' as const,
              toolCallId: call.id,
              toolName: call.name,
              input: call.input,
            })),
          ],
        };
      case 'tool': {
        const result = message.toolResult;
        if (!result) throw new Error('A tool-role message must carry a toolResult');
        return {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              // A structured error (from an MCP isError result) is an
              // object, not a preformatted string — String(obj) would
              // collapse it to "[object Object]" and bury `retryable` from
              // the model. Only a bare string goes through error-text.
              output: result.isError
                ? typeof result.output === 'string'
                  ? { type: 'error-text', value: result.output }
                  : { type: 'error-json', value: result.output as never }
                : { type: 'json', value: result.output as never },
            },
          ],
        };
      }
    }
  });
}

/**
 * `generateText`'s `tools` is a name-keyed record, not an array. Each MCP
 * tool's advertised JSON Schema is wrapped with `jsonSchema()` verbatim — no
 * hand-written schema, no re-derivation from Zod; the MCP SDK already did
 * that derivation once. `dynamicTool` (no `execute`) means `generateText`
 * surfaces the call instead of trying to run it itself: the orchestrator's
 * loop executes tools via the MCP client, not this provider.
 */
function toToolSet(specs: ToolSpec[]): ToolSet {
  return Object.fromEntries(
    specs.map((spec) => [
      spec.name,
      dynamicTool({
        description: spec.description,
        inputSchema: jsonSchema(spec.inputSchema as Parameters<typeof jsonSchema>[0]),
      }),
    ]),
  );
}

function toStopReason(finishReason: string): StopReason {
  switch (finishReason) {
    case 'stop':
      return 'stop';
    case 'tool-calls':
      return 'tool_calls';
    case 'length':
      return 'max_tokens';
    case 'error':
      return 'error';
    default:
      return 'other';
  }
}
