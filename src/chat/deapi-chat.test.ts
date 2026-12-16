import { APICallError } from '@ai-sdk/provider';
import { generateText, jsonSchema, Output, streamText, tool } from 'ai';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { DEAPI_DEFAULT_BASE_URL } from '../deapi-config';
import { createDeAPI } from '../deapi-provider';
import { deapiChatMetadataExtractor } from './deapi-chat';

const CHAT_URL = `${DEAPI_DEFAULT_BASE_URL}/chat/completions`;

function completion(overrides: Record<string, unknown> = {}, cost: number | null = 0.0000099) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'deepseek-v4.1-flash',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'Hi there!' },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 7,
      completion_tokens: 12,
      total_tokens: 19,
      ...(cost === null ? {} : { cost }),
    },
    ...overrides,
  };
}

function jsonFetch(status: number, body: unknown): Mock {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

function sseFetch(chunks: unknown[]): Mock {
  const text =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
    'data: [DONE]\n\n';
  return vi.fn(async () =>
    new Response(text, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  );
}

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return {
    id: 'chatcmpl-2',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

const USAGE_CHUNK = {
  id: 'chatcmpl-2',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'deepseek-v4.1-flash',
  choices: [],
  usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18, cost: 0.00000918 },
};

function sentBody(fetchMock: Mock): Record<string, unknown> {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error('fetch was not called');
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
}

describe('generateText', () => {
  it('posts to <baseURL>/chat/completions with the key and returns text, usage and cost', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'Say hi.',
      maxOutputTokens: 16,
    });

    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(CHAT_URL);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer sk-dp-test');
    expect(sentBody(fetchMock)).toMatchObject({ model: 'deepseek-v4.1-flash', max_tokens: 16 });
    expect(result.text).toBe('Hi there!');
    expect(result.usage.inputTokens).toBe(7);
    expect(result.usage.outputTokens).toBe(12);
    expect(result.providerMetadata?.deapi?.cost).toBe(0.0000099);
  });

  it('leaves cost out when deAPI does not report one', async () => {
    const fetchMock = jsonFetch(200, completion({}, null));
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({ model: deapi('deepseek-v4.1-flash'), prompt: 'Say hi.' });

    expect(result.providerMetadata?.deapi?.cost).toBeUndefined();
  });

  it('sends reasoning_effort from the top-level reasoning option and from provider options', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await generateText({ model: deapi('qwen3.8-flash'), prompt: 'x', reasoning: 'low' });
    expect(sentBody(fetchMock).reasoning_effort).toBe('low');

    await generateText({
      model: deapi('glm-5.3'),
      prompt: 'x',
      providerOptions: { deapi: { reasoningEffort: 'max' } },
    });
    expect(sentBody(fetchMock).reasoning_effort).toBe('max');
  });

  it('returns reasoning_content as reasoning', async () => {
    const fetchMock = jsonFetch(
      200,
      completion({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '208', reasoning_content: '13:15 - 09:47 = 3h28m' },
            finish_reason: 'stop',
          },
        ],
      }),
    );
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({ model: deapi('deepseek-v4.1-flash'), prompt: 'x' });

    expect(result.text).toBe('208');
    expect(result.reasoningText).toBe('13:15 - 09:47 = 3h28m');
  });

  it('returns tool calls', async () => {
    const fetchMock = jsonFetch(
      200,
      completion({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'weather', arguments: '{"city":"Warsaw"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    );
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'Weather in Warsaw?',
      tools: {
        weather: tool({
          description: 'Current weather',
          inputSchema: jsonSchema<{ city: string }>({
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          }),
        }),
      },
    });

    expect(sentBody(fetchMock).tools).toHaveLength(1);
    expect(result.toolCalls[0]?.toolName).toBe('weather');
    expect(result.toolCalls[0]?.input).toEqual({ city: 'Warsaw' });
  });

  it('asks for json_schema, except on glm-5.3 and minimax-m4 which only take json_object', async () => {
    const schema = jsonSchema<{ answer: number }>({
      type: 'object',
      properties: { answer: { type: 'number' } },
      required: ['answer'],
    });
    const fetchMock = jsonFetch(
      200,
      completion({
        choices: [{ index: 0, message: { role: 'assistant', content: '{"answer":208}' }, finish_reason: 'stop' }],
      }),
    );
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'x',
      output: Output.object({ schema }),
    });
    expect((sentBody(fetchMock).response_format as { type: string }).type).toBe('json_schema');
    expect(result.output).toEqual({ answer: 208 });

    const glm = await generateText({ model: deapi('glm-5.3'), prompt: 'x', output: Output.object({ schema }) });
    const body = sentBody(fetchMock);
    expect(body.response_format).toEqual({ type: 'json_object' });
    const messages = body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toContain('"answer"');
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'x' });
    expect(glm.warnings ?? []).toEqual([]);
    expect(glm.output).toEqual({ answer: 208 });

    const minimax = await generateText({ model: deapi('minimax-m4'), prompt: 'x', output: Output.object({ schema }) });
    expect(sentBody(fetchMock).response_format).toEqual({ type: 'json_object' });
    expect(minimax.output).toEqual({ answer: 208 });
  });

  it('keeps the schema in the prompt for a :variant of a model without json_schema, and its name/description', async () => {
    const fetchMock = jsonFetch(
      200,
      completion({ choices: [{ index: 0, message: { role: 'assistant', content: '{"a":1}' }, finish_reason: 'stop' }] }),
    );
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const model = deapi('glm-5.3:economy');

    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      responseFormat: { type: 'json', schema: { type: 'object' }, name: 'result', description: 'the answer' },
    });
    const system = (sentBody(fetchMock).messages as Array<{ content: string }>)[0]?.content;
    expect(system).toContain('(result: the answer)');

    await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }] });
    expect(sentBody(fetchMock).messages).toEqual([{ role: 'user', content: 'plain' }]);
    expect(model.supportedUrls).toBeDefined();
  });

  it('streams structured output on glm-5.3 with the schema as a system message', async () => {
    const fetchMock = sseFetch([chunk({ content: '{"a":1}' }, 'stop'), USAGE_CHUNK]);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = streamText({
      model: deapi('glm-5.3'),
      prompt: 'x',
      output: Output.object({ schema: jsonSchema<{ a: number }>({ type: 'object', properties: { a: { type: 'number' } } }) }),
    });
    await result.consumeStream();
    const body = sentBody(fetchMock);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect((body.messages as Array<{ role: string }>)[0]?.role).toBe('system');
  });

  it('uses a custom baseURL for chat', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', baseURL: 'https://proxy.example/v1/', fetch: fetchMock });

    await generateText({ model: deapi('deepseek-v4.1-flash'), prompt: 'x' });
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.example/v1/chat/completions');
  });

  it('surfaces a 400 from deAPI as an APICallError with its message', async () => {
    const fetchMock = jsonFetch(400, {
      error: {
        message: "Unsupported value: 'turbo' for 'reasoning_effort'.",
        type: 'invalid_request_error',
        param: 'reasoning_effort',
        code: 'invalid_value',
      },
    });
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const error = await generateText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'x',
      providerOptions: { deapi: { reasoningEffort: 'turbo' } },
      maxRetries: 0,
    }).catch((e: unknown) => e);

    expect(APICallError.isInstance(error)).toBe(true);
    expect((error as APICallError).statusCode).toBe(400);
    expect((error as APICallError).message).toContain("Unsupported value: 'turbo'");
  });
});

describe('streamText', () => {
  it('asks for the usage chunk and returns its cost in providerMetadata', async () => {
    const fetchMock = sseFetch([
      chunk({ role: 'assistant', content: 'Hi' }),
      chunk({ content: ' there!' }),
      chunk({}, 'stop'),
      USAGE_CHUNK,
    ]);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = streamText({ model: deapi('deepseek-v4.1-flash'), prompt: 'Say hi.' });

    expect(await result.text).toBe('Hi there!');
    expect(sentBody(fetchMock)).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect((await result.usage).outputTokens).toBe(11);
    expect((await result.providerMetadata)?.deapi?.cost).toBe(0.00000918);
  });

  it('keeps include_usage even when provider options try to turn it off', async () => {
    const fetchMock = sseFetch([chunk({ content: 'ok' }, 'stop'), USAGE_CHUNK]);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = streamText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'x',
      providerOptions: { deapi: { stream_options: { include_usage: false } } },
    });

    await result.consumeStream();
    expect(sentBody(fetchMock).stream_options).toEqual({ include_usage: true });
    expect((await result.providerMetadata)?.deapi?.cost).toBe(0.00000918);
  });
});

describe('deapiChatMetadataExtractor', () => {
  it('ignores bodies and chunks without a numeric usage.cost', async () => {
    for (const parsedBody of [null, 'text', { usage: null }, { usage: 'x' }, { usage: { cost: 'free' } }, { usage: { cost: Number.NaN } }]) {
      expect(await deapiChatMetadataExtractor.extractMetadata({ parsedBody })).toBeUndefined();
    }
    const stream = deapiChatMetadataExtractor.createStreamExtractor();
    stream.processChunk({ usage: { cost: 0.5 } });
    stream.processChunk({ choices: [] });
    expect(stream.buildMetadata()).toEqual({ deapi: { cost: 0.5 } });
  });

  it('reads reasoning_details only from a well-formed first choice', async () => {
    const details = [{ type: 'reasoning.encrypted', data: 't' }];
    for (const parsedBody of [
      { choices: 'x' },
      { choices: [] },
      { choices: [null] },
      { choices: [{ message: null }] },
      { choices: [{ message: 'x' }] },
      { choices: [{ message: { reasoning_details: [] } }] },
      { choices: [{ message: { reasoning_details: 'x' } }] },
      { choices: [{ delta: { reasoning_details: details } }] },
    ]) {
      expect(await deapiChatMetadataExtractor.extractMetadata({ parsedBody })).toBeUndefined();
    }
    expect(
      await deapiChatMetadataExtractor.extractMetadata({
        parsedBody: { choices: [{ message: { reasoning_details: details } }] },
      }),
    ).toEqual({ deapi: { reasoningDetails: details } });

    const stream = deapiChatMetadataExtractor.createStreamExtractor();
    stream.processChunk({ choices: [{ delta: { reasoning_details: details } }] });
    stream.processChunk({ choices: [{ delta: { reasoning_details: details } }] });
    expect(stream.buildMetadata()).toEqual({ deapi: { reasoningDetails: [...details, ...details] } });
  });
});

describe('reasoning', () => {
  it('sends none and max from provider options and the reasoning option', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await generateText({
      model: deapi('seed-2.0-mini'),
      prompt: 'x',
      providerOptions: { deapi: { reasoningEffort: 'none' } },
    });
    expect(sentBody(fetchMock).reasoning_effort).toBe('none');

    await generateText({ model: deapi('qwen3.8-flash'), prompt: 'x', reasoning: 'none' });
    expect(sentBody(fetchMock).reasoning_effort).toBe('none');

    await generateText({ model: deapi('kimi-k3'), prompt: 'x', reasoning: 'max' });
    expect(sentBody(fetchMock).reasoning_effort).toBe('max');

    await generateText({ model: deapi('qwen3.8-flash'), prompt: 'x' });
    expect(sentBody(fetchMock)).not.toHaveProperty('reasoning_effort');
  });

  it('streams reasoning_content as reasoning parts', async () => {
    const fetchMock = sseFetch([
      chunk({ role: 'assistant', reasoning_content: '13:15 - 09:47' }),
      chunk({ reasoning_content: ' = 3h28m' }),
      chunk({ content: '208' }),
      chunk({}, 'stop'),
      USAGE_CHUNK,
    ]);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = streamText({ model: deapi('qwen3.8-flash'), prompt: 'x' });

    expect(await result.text).toBe('208');
    expect(await result.reasoningText).toBe('13:15 - 09:47 = 3h28m');
  });
});

describe('seed reasoning_details', () => {
  const DETAILS = [{ type: 'reasoning.encrypted', format: 'deapi-v1', data: 'tok-1' }];

  function seedCompletion(message: Record<string, unknown>) {
    return completion({
      model: 'seed-2.1-turbo',
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
    });
  }

  it('keeps reasoning_details from generateText and sends it back on the next turn', async () => {
    const fetchMock = jsonFetch(
      200,
      seedCompletion({ content: 'Paris.', reasoning_content: 'Capital of France.', reasoning_details: DETAILS }),
    );
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const model = deapi('seed-2.1-turbo');

    const first = await generateText({ model, prompt: 'Capital of France?' });
    expect(first.reasoningText).toBe('Capital of France.');
    expect(first.providerMetadata?.deapi?.reasoningDetails).toEqual(DETAILS);

    await generateText({
      model,
      messages: [
        { role: 'user', content: 'Capital of France?' },
        ...first.response.messages,
        { role: 'user', content: 'And of Spain?' },
      ],
    });

    const messages = sentBody(fetchMock).messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: 'Paris.',
      reasoning_content: 'Capital of France.',
      reasoning_details: DETAILS,
    });
    expect(messages[0]).not.toHaveProperty('reasoning_details');
    expect(messages[2]).not.toHaveProperty('reasoning_details');
  });

  it('keeps reasoning_details that comes without reasoning text', async () => {
    const fetchMock = jsonFetch(200, seedCompletion({ content: 'Paris.', reasoning_details: DETAILS }));
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const model = deapi('seed-2.0-lite');

    const first = await generateText({ model, prompt: 'Capital of France?' });
    expect(first.text).toBe('Paris.');
    expect(first.reasoningText ?? '').toBe('');

    await generateText({
      model,
      messages: [{ role: 'user', content: 'Capital of France?' }, ...first.response.messages, { role: 'user', content: 'Spain?' }],
    });

    const assistant = (sentBody(fetchMock).messages as Array<Record<string, unknown>>)[1];
    expect(assistant).toEqual({ role: 'assistant', content: 'Paris.', reasoning_details: DETAILS });
  });

  it('keeps reasoning_details from the last stream delta and sends it back', async () => {
    const fetchMock = sseFetch([
      chunk({ role: 'assistant', reasoning_content: 'Capital of France.' }),
      chunk({ content: 'Paris.' }),
      chunk({ reasoning_details: DETAILS }, 'stop'),
      USAGE_CHUNK,
    ]);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const model = deapi('seed-2.1-turbo');

    const first = streamText({ model, prompt: 'Capital of France?' });
    expect(await first.text).toBe('Paris.');
    expect(await first.reasoningText).toBe('Capital of France.');
    expect((await first.providerMetadata)?.deapi).toEqual({ cost: 0.00000918, reasoningDetails: DETAILS });

    const second = jsonFetch(200, seedCompletion({ content: 'Madrid.' }));
    const next = createDeAPI({ apiKey: 'sk-dp-test', fetch: second });
    await generateText({
      model: next('seed-2.1-turbo'),
      messages: [
        { role: 'user', content: 'Capital of France?' },
        ...(await first.response).messages,
        { role: 'user', content: 'And of Spain?' },
      ],
    });

    expect((sentBody(second).messages as Array<Record<string, unknown>>)[1]).toEqual({
      role: 'assistant',
      content: 'Paris.',
      reasoning_content: 'Capital of France.',
      reasoning_details: DETAILS,
    });
  });

  it('takes reasoning_details from message-level provider options too', async () => {
    const fetchMock = jsonFetch(200, seedCompletion({ content: 'Madrid.' }));
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await generateText({
      model: deapi('seed-2.0-pro'),
      messages: [
        { role: 'user', content: 'Capital of France?' },
        { role: 'assistant', content: 'Paris.', providerOptions: { deapi: { reasoningDetails: DETAILS } } },
        { role: 'user', content: 'And of Spain?' },
      ],
    });

    expect((sentBody(fetchMock).messages as Array<Record<string, unknown>>)[1]).toEqual({
      role: 'assistant',
      content: 'Paris.',
      reasoning_details: DETAILS,
    });
  });

  it('sends nothing extra for models without reasoning_details', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const model = deapi('deepseek-v4.1-flash');

    const first = await generateText({ model, prompt: 'Say hi.' });
    expect(first.providerMetadata?.deapi).toEqual({ cost: 0.0000099 });

    await generateText({ model, messages: [{ role: 'user', content: 'Say hi.' }, ...first.response.messages] });
    expect((sentBody(fetchMock).messages as Array<Record<string, unknown>>)[1]).toEqual({
      role: 'assistant',
      content: 'Hi there!',
    });
  });
});

describe('cost header', () => {
  function headerFetch(body: unknown, cost: string): Mock {
    return vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-deapi-cost': cost },
      }),
    );
  }

  it('takes the cost from X-DeAPI-Cost when the body has no usage.cost', async () => {
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: headerFetch(completion({}, null), '0.0000123') });
    const result = await generateText({ model: deapi('seed-2.0-mini'), prompt: 'x' });
    expect(result.providerMetadata?.deapi?.cost).toBe(0.0000123);
  });

  it('prefers usage.cost and ignores an unreadable header', async () => {
    const both = createDeAPI({ apiKey: 'sk-dp-test', fetch: headerFetch(completion(), '0.5') });
    expect((await generateText({ model: both('seed-2.0-mini'), prompt: 'x' })).providerMetadata?.deapi?.cost).toBe(
      0.0000099,
    );

    const bad = createDeAPI({ apiKey: 'sk-dp-test', fetch: headerFetch(completion({}, null), 'n/a') });
    expect((await generateText({ model: bad('seed-2.0-mini'), prompt: 'x' })).providerMetadata?.deapi?.cost).toBeUndefined();
  });
});

describe('image input and tool choice', () => {
  it('sends an image as a base64 data URL in image_url', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await generateText({
      model: deapi('qwen3.8-flash'),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in the picture?' },
            { type: 'image', image: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' },
          ],
        },
      ],
    });

    expect((sentBody(fetchMock).messages as Array<Record<string, unknown>>)[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'What is in the picture?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } },
      ],
    });
  });

  it('downloads image URLs itself instead of passing them to deAPI', () => {
    const deapi = createDeAPI({ apiKey: 'sk-dp-test' });
    expect(deapi('qwen3.8-flash').supportedUrls).toEqual({});
  });

  it('sends a named tool choice as an OpenAI function choice', async () => {
    const fetchMock = jsonFetch(200, completion());
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await generateText({
      model: deapi('deepseek-v4.1-flash'),
      prompt: 'Weather in Warsaw?',
      tools: {
        weather: tool({
          inputSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } } }),
        }),
      },
      toolChoice: { type: 'tool', toolName: 'weather' },
      // The mocked answer has no tool call, which the AI SDK reports as an error.
    }).catch(() => undefined);

    expect(sentBody(fetchMock).tool_choice).toEqual({ type: 'function', function: { name: 'weather' } });
  });
});

describe('retries', () => {
  function errorFetch(status: number, body: unknown, headers: Record<string, string> = {}): Mock {
    return vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      }),
    );
  }

  async function failedCall(fetchMock: Mock): Promise<APICallError> {
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const error = await generateText({ model: deapi('seed-2.0-mini'), prompt: 'x' }).catch(
      (e: unknown) => e,
    );
    expect(APICallError.isInstance(error)).toBe(true);
    return error as APICallError;
  }

  it('does not retry a 5xx, which may already have been billed', async () => {
    const fetchMock = errorFetch(502, { error: { message: 'Upstream failed.', type: 'server_error' } });

    const error = await failedCall(fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.statusCode).toBe(502);
    expect(error.isRetryable).toBe(false);
    expect(error.message).toBe('Upstream failed.');
    expect(error.data).toEqual({ error: { message: 'Upstream failed.', type: 'server_error' } });
  });

  it('does not retry a network error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    });

    const error = await failedCall(fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.isRetryable).toBe(false);
    expect(error.message).toContain('socket hang up');
  });

  it('still retries a 429 rate limit', async () => {
    const fetchMock = errorFetch(
      429,
      { error: { message: 'Rate limit reached.', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
      { 'retry-after-ms': '1' },
    );

    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const error = await generateText({ model: deapi('seed-2.0-mini'), prompt: 'x', maxRetries: 1 }).catch(
      (e: unknown) => e,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(error)).toContain('Rate limit reached.');
  });

  it('does not retry a 429 for missing balance', async () => {
    for (const body of [
      { error: { message: 'You exceeded your quota.', type: 'insufficient_quota' } },
      { error: { message: 'Out of credit.', code: 'insufficient_quota' } },
      { error: { message: 'Not enough balance.' } },
    ]) {
      const fetchMock = errorFetch(429, body, { 'retry-after-ms': '1' });

      const error = await failedCall(fetchMock);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error.statusCode).toBe(429);
      expect(error.isRetryable).toBe(false);
    }
  });

  it('does not retry a failed stream start', async () => {
    const fetchMock = errorFetch(503, { error: { message: 'Overloaded.' } });
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    let caught: unknown;

    const result = streamText({
      model: deapi('seed-2.0-mini'),
      prompt: 'x',
      onError: ({ error }) => {
        caught = error;
      },
    });
    await result.consumeStream();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(APICallError.isInstance(caught)).toBe(true);
    expect((caught as APICallError).isRetryable).toBe(false);
  });

  it('leaves non-retryable errors as they are', async () => {
    const fetchMock = errorFetch(400, { error: { message: 'Bad request.' } });

    const error = await failedCall(fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.statusCode).toBe(400);
    expect(error.isRetryable).toBe(false);
  });
});
