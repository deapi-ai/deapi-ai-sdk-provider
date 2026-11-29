import { APICallError } from '@ai-sdk/provider';
import type {
  JSONValue,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  SharedV4ProviderMetadata,
} from '@ai-sdk/provider';
import type { MetadataExtractor } from '@ai-sdk/openai-compatible';

/**
 * Known chat model ids on deAPI's OpenAI-compatible surface. The id type stays
 * open (`string & {}`): the live list for a key is `GET /v1/models`, and new
 * models work without a release.
 */
export type DeAPIChatModelId =
  | 'deepseek-v4.1-flash'
  | 'deepseek-v4.1-flash:economy'
  | 'glm-5.3'
  | 'glm-5.3-flash'
  | 'gpt-6-luna'
  | 'hy3'
  | 'kimi-k3'
  | 'qwen3.8-flash'
  | 'qwen3.8-max'
  | 'seed-2.0-lite'
  | 'seed-2.0-mini'
  | 'seed-2.0-pro'
  | 'seed-2.1-turbo'
  | (string & {});

/**
 * Options accepted under `providerOptions.deapi` for chat models. Any other
 * key is forwarded to the request body unchanged.
 */
export interface DeAPIChatOptions {
  /**
   * `reasoning_effort` sent as is: `none`, `minimal`, `low`, `medium`, `high`,
   * `xhigh` or `max`. Models differ in which levels they accept (`glm-5.3`:
   * `low`, `high`, `max`); a level a model does not take is answered with a
   * 400 that lists the supported values. The top-level `reasoning` call option
   * maps to the same field.
   */
  reasoningEffort?: string | null;
  /** End-user identifier, sent as `user`. */
  user?: string;
  /** Sent as `verbosity`. */
  textVerbosity?: string;
  /** `strict` flag of the `json_schema` response format (structured output). */
  strictJsonSchema?: boolean;
}

/**
 * Chat models that reject `response_format: json_schema`, matched on the id
 * before any `:` variant suffix. For these the model asks for `json_object`
 * and the schema goes into a system message instead (see
 * {@link withDeAPIChatDefaults}).
 */
const MODELS_WITHOUT_JSON_SCHEMA: ReadonlySet<string> = new Set(['glm-5.3']);

export function supportsJsonSchema(modelId: string): boolean {
  return !MODELS_WITHOUT_JSON_SCHEMA.has(modelId.replace(/:.*/s, ''));
}

/**
 * Moves the JSON schema of a structured-output call into a leading system
 * message, for models that only take `response_format: json_object`. The
 * schema is removed from `responseFormat`, so the request asks for
 * `json_object` and the model still sees the shape it has to return.
 */
function schemaToPrompt(
  options: LanguageModelV4CallOptions,
): LanguageModelV4CallOptions {
  const format = options.responseFormat;
  if (format?.type !== 'json' || format.schema == null) return options;
  const about = [format.name, format.description].filter(Boolean).join(': ');
  const instruction =
    'Respond only with a JSON value matching this JSON schema' +
    (about ? ` (${about})` : '') +
    `:\n${JSON.stringify(format.schema)}`;
  return {
    ...options,
    responseFormat: { type: 'json' },
    prompt: [{ role: 'system', content: instruction }, ...options.prompt],
  };
}

/** `providerMetadata.deapi` / `providerOptions.deapi` as a plain record. */
function deapiRecord(
  value: SharedV4ProviderMetadata | undefined,
): Record<string, JSONValue | undefined> | undefined {
  return value?.deapi;
}

/** The `reasoningDetails` array stored under `deapi`, if any. */
function storedReasoningDetails(
  value: SharedV4ProviderMetadata | undefined,
): JSONValue[] | undefined {
  const details = deapiRecord(value)?.reasoningDetails;
  return Array.isArray(details) && details.length > 0 ? details : undefined;
}

/**
 * Sends the encrypted reasoning state back. Some seed models (`seed-2.0-lite`,
 * `seed-2.0-pro`, `seed-2.1-turbo`) return `reasoning_details` with each answer and expect it unchanged on that
 * assistant message in the next turn. The provider keeps it on the reasoning
 * part (`providerMetadata.deapi.reasoningDetails`), which the AI SDK carries
 * into `response.messages`; here it goes back onto the assistant message as
 * `reasoning_details`. A message-level `providerOptions.deapi.reasoningDetails`
 * works too, for messages stored by hand.
 */
function sendReasoningDetailsBack(
  options: LanguageModelV4CallOptions,
): LanguageModelV4CallOptions {
  let changed = false;
  const prompt = options.prompt.map((message) => {
    if (message.role !== 'assistant') return message;
    const details = [
      ...(storedReasoningDetails(message.providerOptions) ?? []),
      ...message.content.flatMap((part) =>
        part.type === 'reasoning'
          ? (storedReasoningDetails(part.providerOptions) ?? [])
          : [],
      ),
    ];
    if (details.length === 0) return message;
    changed = true;
    return {
      ...message,
      providerOptions: {
        ...message.providerOptions,
        openaiCompatible: {
          ...message.providerOptions?.openaiCompatible,
          reasoning_details: details,
        },
      },
    };
  }) as LanguageModelV4Prompt;
  return changed ? { ...options, prompt } : options;
}

/**
 * Puts `providerMetadata.deapi.reasoningDetails` (read from the response by
 * {@link deapiChatMetadataExtractor}) on the reasoning part, so the AI SDK
 * keeps it in `response.messages` for the next turn. Adds an empty reasoning
 * part when the answer carried the state without reasoning text.
 */
function attachReasoningDetails(
  content: LanguageModelV4Content[],
  details: JSONValue[],
): LanguageModelV4Content[] {
  const index = content.findIndex((part) => part.type === 'reasoning');
  if (index === -1) {
    return [
      {
        type: 'reasoning',
        text: '',
        providerMetadata: { deapi: { reasoningDetails: details } },
      },
      ...content,
    ];
  }
  return content.map((part, i) =>
    i === index && part.type === 'reasoning'
      ? {
          ...part,
          providerMetadata: {
            ...part.providerMetadata,
            deapi: {
              ...deapiRecord(part.providerMetadata),
              reasoningDetails: details,
            },
          },
        }
      : part,
  );
}

/**
 * Falls back to the `X-DeAPI-Cost` header (USD) when a non-streaming answer
 * has no `usage.cost` in its body.
 */
function costFromHeader(
  headers: Record<string, string | undefined> | undefined,
): number | undefined {
  const raw = headers?.['x-deapi-cost']?.trim();
  if (!raw) return undefined;
  const cost = Number(raw);
  return Number.isFinite(cost) ? cost : undefined;
}

/** True for a 429 that means "no balance", not "slow down". */
function isOutOfBalance(error: APICallError): boolean {
  const body = error.data as
    | { error?: { code?: unknown; type?: unknown } }
    | undefined;
  const code = body?.error?.code;
  const type = body?.error?.type;
  return (
    code === 'insufficient_quota' ||
    type === 'insufficient_quota' ||
    /insufficient (?:balance|quota)|not enough balance/i.test(error.message)
  );
}

/**
 * Chat requests are not deduplicated by deAPI: a retried request is a new,
 * billed one, even when the first attempt failed after the model ran. So a
 * failed chat call is retryable by the AI SDK only when it was certainly not
 * served: a 429 rate limit. 5xx answers, timeouts and network errors, and a
 * 429 for missing balance, are marked not retryable.
 */
function withoutBilledRetries(error: unknown): unknown {
  if (!APICallError.isInstance(error) || !error.isRetryable) return error;
  if (error.statusCode === 429 && !isOutOfBalance(error)) return error;
  return new APICallError({
    message: error.message,
    url: error.url,
    requestBodyValues: error.requestBodyValues,
    statusCode: error.statusCode,
    responseHeaders: error.responseHeaders,
    responseBody: error.responseBody,
    cause: error.cause,
    isRetryable: false,
    data: error.data,
  });
}

/** Runs a model call, applying {@link withoutBilledRetries} to its error. */
async function guardRetries<T>(call: () => PromiseLike<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw withoutBilledRetries(error);
  }
}

/** Stream part id of the reasoning part that carries `reasoningDetails`. */
const REASONING_STATE_PART_ID = 'deapi-reasoning-details';

/**
 * Wraps a deAPI chat model:
 *
 * - models without `json_schema` support get the schema of a structured-output
 *   call as a system message (see {@link schemaToPrompt});
 * - `reasoning_details` (some seed models) is kept on the reasoning part and sent
 *   back on the assistant message in the next turn;
 * - a non-streaming answer without `usage.cost` takes the cost from the
 *   `X-DeAPI-Cost` header;
 * - failed calls are retryable only on a 429 rate limit (see
 *   {@link withoutBilledRetries}).
 *
 * All other members are forwarded unchanged.
 */
export function withDeAPIChatDefaults(
  model: LanguageModelV4,
  { jsonSchema }: { jsonSchema: boolean },
): LanguageModelV4 {
  const prepare = (
    options: LanguageModelV4CallOptions,
  ): LanguageModelV4CallOptions => {
    const withState = sendReasoningDetailsBack(options);
    return jsonSchema ? withState : schemaToPrompt(withState);
  };

  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    async doGenerate(options) {
      const result = await guardRetries(() => model.doGenerate(prepare(options)));
      let { content, providerMetadata } = result;

      const details = storedReasoningDetails(providerMetadata);
      if (details) content = attachReasoningDetails(content, details);

      if (deapiRecord(providerMetadata)?.cost === undefined) {
        const cost = costFromHeader(result.response?.headers);
        if (cost !== undefined) {
          providerMetadata = {
            ...providerMetadata,
            deapi: { ...deapiRecord(providerMetadata), cost },
          };
        }
      }
      return { ...result, content, providerMetadata };
    },
    async doStream(options) {
      const result = await guardRetries(() => model.doStream(prepare(options)));
      // reasoning_details arrives with the last delta, after the reasoning
      // text has ended, so it gets a reasoning part of its own just before
      // the finish part.
      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            const details =
              part.type === 'finish'
                ? storedReasoningDetails(part.providerMetadata)
                : undefined;
            if (details) {
              controller.enqueue({
                type: 'reasoning-start',
                id: REASONING_STATE_PART_ID,
              });
              controller.enqueue({
                type: 'reasoning-end',
                id: REASONING_STATE_PART_ID,
                providerMetadata: { deapi: { reasoningDetails: details } },
              });
            }
            controller.enqueue(part);
          },
        }),
      );
      return { ...result, stream };
    },
  };
}

/** Reads deAPI's `usage.cost` (USD) from a response body or stream chunk. */
function costOf(value: unknown): number | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  const usage = (value as { usage?: unknown }).usage;
  if (usage == null || typeof usage !== 'object') return undefined;
  const cost = (usage as { cost?: unknown }).cost;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
}

/**
 * Reads `reasoning_details` from the first choice of a response body
 * (`message`) or stream chunk (`delta`).
 */
function reasoningDetailsOf(
  value: unknown,
  key: 'message' | 'delta',
): JSONValue[] | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  const choices = (value as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return undefined;
  const first: unknown = choices[0];
  if (first == null || typeof first !== 'object') return undefined;
  const entry = (first as Record<string, unknown>)[key];
  if (entry == null || typeof entry !== 'object') return undefined;
  const details = (entry as { reasoning_details?: unknown }).reasoning_details;
  return Array.isArray(details) && details.length > 0
    ? (details as JSONValue[])
    : undefined;
}

function metadata(
  cost: number | undefined,
  reasoningDetails: JSONValue[] | undefined,
): SharedV4ProviderMetadata | undefined {
  if (cost === undefined && reasoningDetails === undefined) return undefined;
  return {
    deapi: {
      ...(cost === undefined ? {} : { cost }),
      ...(reasoningDetails === undefined ? {} : { reasoningDetails }),
    },
  };
}

/**
 * Surfaces the amount deAPI charged for a chat call as
 * `providerMetadata.deapi.cost` (USD). deAPI reports it as `usage.cost` in the
 * response body and, when streaming, in the final usage chunk (the model always
 * asks for that chunk with `stream_options.include_usage`).
 *
 * Also reads the encrypted reasoning state of some seed models
 * (`reasoning_details`) into `providerMetadata.deapi.reasoningDetails`;
 * {@link withDeAPIChatDefaults} moves it onto the reasoning part.
 */
export const deapiChatMetadataExtractor: MetadataExtractor = {
  async extractMetadata({ parsedBody }) {
    return metadata(costOf(parsedBody), reasoningDetailsOf(parsedBody, 'message'));
  },
  createStreamExtractor() {
    let cost: number | undefined;
    const details: JSONValue[] = [];
    return {
      processChunk(parsedChunk: unknown) {
        cost = costOf(parsedChunk) ?? cost;
        details.push(...(reasoningDetailsOf(parsedChunk, 'delta') ?? []));
      },
      buildMetadata() {
        return metadata(cost, details.length > 0 ? details : undefined);
      },
    };
  },
};
