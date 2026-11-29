import { APICallError } from '@ai-sdk/provider';
import { generateText, stepCountIs } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DEAPI_DEFAULT_BASE_URL } from '../deapi-config';
import { createDeAPI } from '../deapi-provider';
import {
  type DeAPIWebToolResult,
  DEAPI_WEB_BASE_URL,
  DEAPI_WEB_NOT_AVAILABLE_MESSAGE,
} from './deapi-web-tools';

const SEARCH_URL = 'https://api.deapi.ai/api/v2/web/search';
const CONTENTS_URL = 'https://api.deapi.ai/api/v2/web/contents';
const CALL = { toolCallId: 'call-1', messages: [], context: {} };

function jsonFetch(status: number, body: unknown, headers: Record<string, string> = {}): Mock {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    }),
  );
}

function lastRequest(fetchMock: Mock): { url: string; init: RequestInit; body: Record<string, unknown> } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error('fetch was not called');
  const init = call[1] as RequestInit;
  return { url: String(call[0]), init, body: JSON.parse(String(init.body)) as Record<string, unknown> };
}

const SEARCH_RESPONSE = {
  request_id: 'dc260284-883c-44be-b61b-ef82a3486a50',
  cost: 0.0084,
  results: [
    {
      url: 'https://example.com/a',
      title: 'A',
      published_at: '2026-10-20T08:48:00+00:00',
      excerpts: ['First passage.'],
    },
    { url: 'https://example.com/b', title: 'B' },
  ],
};

async function failure(fetchMock: Mock): Promise<APICallError> {
  const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
  const error = await Promise.resolve(deapi.tools.webSearch().execute!({ query: 'x' }, CALL)).catch(
    (e: unknown) => e,
  );
  expect(APICallError.isInstance(error)).toBe(true);
  return error as APICallError;
}

describe('deapi.tools.webSearch', () => {
  it('posts the query to the native web search with the key and returns cost and results', async () => {
    const fetchMock = jsonFetch(200, SEARCH_RESPONSE);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock, headers: { 'X-Trace': 't-1' } });

    const result = await deapi.tools.webSearch().execute!({ query: 'open image models' }, CALL);

    const { url, init, body } = lastRequest(fetchMock);
    expect(url).toBe(SEARCH_URL);
    expect(DEAPI_WEB_BASE_URL).toBe('https://api.deapi.ai/api/v2');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-dp-test');
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-trace')).toBe('t-1');
    expect(body).toEqual({ query: 'open image models', include: { excerpts: { query: 'open image models' } } });
    expect(result).toEqual({
      requestId: SEARCH_RESPONSE.request_id,
      cost: 0.0084,
      results: SEARCH_RESPONSE.results,
    });
  });

  it('maps your settings and the model input onto the request body', async () => {
    const fetchMock = jsonFetch(200, SEARCH_RESPONSE);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await deapi.tools
      .webSearch({
        mode: 'balanced',
        limit: 5,
        include: {
          text: { maxLength: 2000 },
          excerpts: { query: 'pricing' },
          summary: true,
          freshnessHours: 0,
        },
        onlyDomains: ['docs.deapi.ai'],
        country: 'PL',
      })
      .execute!(
        {
          query: 'web search price',
          goal: 'compare prices',
          onlyDomains: ['ignored.example'],
          skipDomains: ['spam.example'],
          publishedAfter: '2026-01-01',
          publishedBefore: '2026-11-01',
        },
        CALL,
      );

    expect(lastRequest(fetchMock).body).toEqual({
      query: 'web search price',
      goal: 'compare prices',
      mode: 'balanced',
      limit: 5,
      only_domains: ['docs.deapi.ai'],
      skip_domains: ['spam.example'],
      published_after: '2026-01-01',
      published_before: '2026-11-01',
      country: 'PL',
      include: {
        text: { max_length: 2000 },
        excerpts: { query: 'pricing' },
        summary: { query: 'web search price' },
        freshness_hours: 0,
      },
    });
  });

  it('sends no include for include: {} and accepts a response without request_id', async () => {
    const fetchMock = jsonFetch(200, { cost: 0.0048, results: [] });
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await deapi.tools
      .webSearch({ mode: 'quick', include: { text: true, excerpts: false } })
      .execute!({ query: 'x' }, CALL);
    expect(lastRequest(fetchMock).body).toEqual({ query: 'x', mode: 'quick', include: { text: true } });
    expect(result).toEqual({ cost: 0.0048, results: [] });

    await deapi.tools.webSearch({ include: {} }).execute!({ query: 'x' }, CALL);
    expect(lastRequest(fetchMock).body).toEqual({ query: 'x' });
  });

  it('forwards the abort signal', async () => {
    const fetchMock = jsonFetch(200, SEARCH_RESPONSE);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });
    const controller = new AbortController();

    await deapi.tools.webSearch().execute!({ query: 'x' }, { ...CALL, abortSignal: controller.signal });

    expect(lastRequest(fetchMock).init.signal).toBe(controller.signal);
  });

  it('uses the global fetch when the provider has none', async () => {
    const fetchMock = jsonFetch(200, SEARCH_RESPONSE);
    vi.stubGlobal('fetch', fetchMock);
    try {
      const deapi = createDeAPI({ apiKey: 'sk-dp-test' });
      await deapi.tools.webSearch().execute!({ query: 'x' }, CALL);
      expect(lastRequest(fetchMock).url).toBe(SEARCH_URL);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('has a description and an input schema for the model', () => {
    const deapi = createDeAPI({ apiKey: 'sk-dp-test' });
    const search = deapi.tools.webSearch();
    const contents = deapi.tools.webContents();
    expect(search.description).toMatch(/Search the web/);
    expect(contents.description).toMatch(/Read web pages/);
    expect(search.inputSchema).toBeDefined();
    expect(contents.inputSchema).toBeDefined();
  });
});

describe('deapi.tools.webContents', () => {
  it('asks for the page text by default and keeps pages that could not be read', async () => {
    const response = {
      request_id: 'ddb2e452-de33-4eb3-9763-8d339794bc4a',
      cost: 0.0012,
      results: [
        { url: 'https://example.com/', status: 'ok', title: 'Example', text: 'Hello.' },
        { url: 'https://example.com/missing', status: 'not_found' },
        { url: 'https://unreachable.example/page', status: 'unknown', reason: 'fetch_failed' },
      ],
    };
    const fetchMock = jsonFetch(200, response);
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = (await deapi.tools.webContents().execute!(
      { urls: response.results.map((page) => page.url) },
      CALL,
    )) as DeAPIWebToolResult;

    const { url, body } = lastRequest(fetchMock);
    expect(url).toBe(CONTENTS_URL);
    expect(body).toEqual({ urls: response.results.map((page) => page.url), text: true });
    expect(result.cost).toBe(0.0012);
    expect(result.results).toEqual(response.results);
    expect(result.results[2]).toEqual({ url: 'https://unreachable.example/page', status: 'unknown', reason: 'fetch_failed' });
  });

  it('maps your settings and steers excerpts and summary with the model query', async () => {
    const fetchMock = jsonFetch(200, { request_id: 'r', cost: 0, results: [] });
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    await deapi.tools
      .webContents({ text: { maxLength: 500 }, excerpts: true, summary: { query: 'mine' }, freshnessHours: 24 })
      .execute!({ urls: ['https://example.com/'], query: 'pricing' }, CALL);
    expect(lastRequest(fetchMock).body).toEqual({
      urls: ['https://example.com/'],
      text: { max_length: 500 },
      excerpts: { query: 'pricing' },
      summary: { query: 'mine' },
      freshness_hours: 24,
    });

    await deapi.tools.webContents({ excerpts: true }).execute!({ urls: ['https://example.com/'] }, CALL);
    expect(lastRequest(fetchMock).body).toEqual({ urls: ['https://example.com/'], excerpts: true });
  });
});

describe('web tool errors', () => {
  it('turns a 404 into the limited availability message', async () => {
    const error = await failure(jsonFetch(404, { message: 'Not Found.' }));

    expect(error.message).toBe(DEAPI_WEB_NOT_AVAILABLE_MESSAGE);
    expect(error.message).toBe('Web search is in limited availability; accounts without access get a 404.');
    expect(error.statusCode).toBe(404);
    expect(error.isRetryable).toBe(false);
    expect(error.url).toBe(SEARCH_URL);
  });

  it('keeps the API message of a 422 and does not mark it retryable', async () => {
    const error = await failure(jsonFetch(422, { message: 'Not enough balance.', code: 'insufficient_balance' }));

    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('Not enough balance.');
    expect(error.isRetryable).toBe(false);
  });

  it('does not mark a 503 or a network error retryable', async () => {
    const unavailable = await failure(jsonFetch(503, { message: 'The service is at capacity.', code: 'capacity' }));
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.message).toBe('The service is at capacity.');
    expect(unavailable.isRetryable).toBe(false);

    const network = await failure(
      vi.fn(async () => {
        throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
      }),
    );
    expect(network.isRetryable).toBe(false);
  });

  it('keeps a plain 429 retryable, but not a 429 for missing balance', async () => {
    const limited = await failure(
      jsonFetch(429, { message: 'Too many web calls in progress.', code: 'concurrency_limited' }, { 'retry-after': '1' }),
    );
    expect(limited.statusCode).toBe(429);
    expect(limited.isRetryable).toBe(true);

    const broke = await failure(jsonFetch(429, { message: 'Out of credit.', code: 'insufficient_balance' }));
    expect(broke.isRetryable).toBe(false);
  });
});

describe('web tools: lazy auth', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.DEAPI_API_KEY;
    delete process.env.DEAPI_API_KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DEAPI_API_KEY;
    else process.env.DEAPI_API_KEY = saved;
  });

  it('builds the tools without a key and fails only when a tool runs', async () => {
    const fetchMock = jsonFetch(200, SEARCH_RESPONSE);
    const deapi = createDeAPI({ fetch: fetchMock });
    const search = deapi.tools.webSearch();

    await expect(Promise.resolve(search.execute!({ query: 'x' }, CALL))).rejects.toThrow(/DEAPI_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('web tools with a deAPI chat model', () => {
  it('runs a web search the model asks for and answers from the results', async () => {
    const toolCall = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'qwen3.8-flash',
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
                function: { name: 'webSearch', arguments: '{"query":"latest FLUX release"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.000001 },
    };
    const answer = {
      ...toolCall,
      choices: [{ index: 0, message: { role: 'assistant', content: 'FLUX.2 (example.com/a).' }, finish_reason: 'stop' }],
    };
    const chatReplies = [toolCall, answer];
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      const body = url === SEARCH_URL ? SEARCH_RESPONSE : chatReplies.shift();
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const deapi = createDeAPI({ apiKey: 'sk-dp-test', fetch: fetchMock });

    const result = await generateText({
      model: deapi('qwen3.8-flash'),
      prompt: 'What is the latest FLUX release?',
      tools: { webSearch: deapi.tools.webSearch() },
      stopWhen: stepCountIs(3),
    });

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toEqual([
      `${DEAPI_DEFAULT_BASE_URL}/chat/completions`,
      SEARCH_URL,
      `${DEAPI_DEFAULT_BASE_URL}/chat/completions`,
    ]);
    expect(result.text).toBe('FLUX.2 (example.com/a).');
    const toolResult = result.steps[0]?.toolResults[0];
    expect(toolResult?.output).toMatchObject({ cost: 0.0084 });

    const second = JSON.parse(String(((fetchMock.mock.calls[2] as unknown[])[1] as RequestInit).body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const toolMessage = second.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toContain('First passage.');
  });
});
