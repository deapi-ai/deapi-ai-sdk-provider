import { APICallError } from '@ai-sdk/provider';
import {
  type FetchFunction,
  type Tool,
  combineHeaders,
  createJsonErrorResponseHandler,
  createJsonResponseHandler,
  postJsonToApi,
  tool,
} from '@ai-sdk/provider-utils';
import { z } from 'zod';
import { guardRetries } from '../deapi-retry';

/**
 * Base URL of deAPI's native API, used ONLY by the web tools. Web search and
 * web contents exist on the native API alone; they are synchronous (the
 * results come back in the response), so they fit an AI SDK tool. Every model
 * of this provider stays on the OpenAI-compatible base URL.
 */
export const DEAPI_WEB_BASE_URL = 'https://api.deapi.ai/api/v2';

/** Message of the error thrown when the account has no web search access. */
export const DEAPI_WEB_NOT_AVAILABLE_MESSAGE =
  'Web search is in limited availability; accounts without access get a 404.';

/** Page text: `true` for the API default length, or your own cap. */
export type DeAPIWebTextOption = boolean | { maxLength: number };

/** `true`, or a question that steers the excerpts or the summary. */
export type DeAPIWebQueryOption = boolean | { query: string };

/** Settings of `deapi.tools.webSearch()`, fixed by you, not by the model. */
export interface DeAPIWebSearchToolOptions {
  /** `quick` (faster, cheaper, no summary) or `balanced` (the API default). */
  mode?: 'quick' | 'balanced';
  /** Maximum number of results (the API default when omitted). */
  limit?: number;
  /**
   * Page content returned with each result. Defaults to `{ excerpts: true }`:
   * the passages most relevant to the query, which the search price includes.
   * Pass `{}` for links, titles and metadata only. `summary` is billed per
   * result.
   */
  include?: {
    text?: DeAPIWebTextOption;
    excerpts?: DeAPIWebQueryOption;
    summary?: DeAPIWebQueryOption;
    /** Re-fetch a stored copy older than this many hours; `0` = always live. */
    freshnessHours?: number;
  };
  /** Search only these hostnames. Overrides `onlyDomains` from the model. */
  onlyDomains?: string[];
  /** Never return these hostnames. Overrides `skipDomains` from the model. */
  skipDomains?: string[];
  /** ISO 3166-1 alpha-2 country code: a ranking preference, not a filter. */
  country?: string;
}

/** Settings of `deapi.tools.webContents()`, fixed by you, not by the model. */
export interface DeAPIWebContentsToolOptions {
  /** Page text. Defaults to `true` when none of the three is set. */
  text?: DeAPIWebTextOption;
  /** The most relevant passages of each page. */
  excerpts?: DeAPIWebQueryOption;
  /** An AI-written summary of each page. */
  summary?: DeAPIWebQueryOption;
  /** Re-fetch a stored copy older than this many hours; `0` = always live. */
  freshnessHours?: number;
}

/**
 * One page of a web search or web contents result, as deAPI returns it.
 * Fields a page does not have are left out. `status` is set on web contents
 * results (`ok`, `not_found`, `timeout`, … or `unknown`, possibly with a
 * `reason`); pages that are not `ok` carry only `url`, `status` and maybe
 * `reason`.
 */
export interface DeAPIWebPage {
  url: string;
  status?: string;
  reason?: string;
  title?: string;
  published_at?: string;
  author?: string;
  image?: string;
  favicon?: string;
  text?: string;
  excerpts?: string[];
  summary?: string;
  [key: string]: unknown;
}

/** What a web tool returns to the model (and in `toolResults`). */
export interface DeAPIWebToolResult {
  /** Identifies the call in deAPI's usage report. */
  requestId?: string;
  /** USD charged for this call; `0` when nothing was charged. */
  cost: number;
  /** The pages, in the order deAPI returned them. */
  results: DeAPIWebPage[];
}

/** Everything the web tools need from the provider. */
export interface DeAPIWebToolsConfig {
  /** Lazy resolver of the `Authorization` header (and user headers). */
  headers: () => Record<string, string | undefined>;
  /** Custom fetch from the provider settings, if any. */
  fetch?: FetchFunction;
}

/**
 * Error body of the native web endpoints: `message` always, `code` on some
 * answers (`insufficient_balance`, `concurrency_limited`, `capacity`, …) and
 * `errors` on a validation error.
 */
const webErrorSchema = z.object({
  message: z.string(),
  code: z.string().nullish(),
  errors: z.unknown().optional(),
});

const webFailedResponseHandler = createJsonErrorResponseHandler({
  errorSchema: webErrorSchema,
  errorToMessage: (data) => data.message,
});

const webResponseSchema = z.object({
  request_id: z.string().nullish(),
  cost: z.number(),
  results: z.array(z.looseObject({ url: z.string() })),
});

const webSearchInputSchema = z.object({
  query: z.string().min(1).describe('What to search for, in natural language.'),
  goal: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional: what the results are for, e.g. "peer-reviewed sources from the last year". Helps ranking; it is not searched for.',
    ),
  onlyDomains: z
    .array(z.string())
    .optional()
    .describe('Optional: return results only from these hostnames, e.g. "arxiv.org".'),
  skipDomains: z
    .array(z.string())
    .optional()
    .describe('Optional: never return results from these hostnames.'),
  publishedAfter: z
    .string()
    .optional()
    .describe('Optional: only pages published on or after this ISO 8601 date.'),
  publishedBefore: z
    .string()
    .optional()
    .describe('Optional: only pages published on or before this ISO 8601 date.'),
});

const webContentsInputSchema = z.object({
  urls: z
    .array(z.string())
    .min(1)
    .describe('The http(s) URLs of the pages to read, without duplicates.'),
  query: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional: what you are looking for on these pages; focuses the excerpts and the summary.',
    ),
});

export type DeAPIWebSearchInput = z.infer<typeof webSearchInputSchema>;
export type DeAPIWebContentsInput = z.infer<typeof webContentsInputSchema>;

function textOption(value: DeAPIWebTextOption | undefined): unknown {
  return typeof value === 'object' ? { max_length: value.maxLength } : value;
}

/**
 * `true` becomes `{ query }` when the model gave a query, so excerpts and
 * summaries follow what it is looking for. An explicit query you set wins.
 */
function queryOption(
  value: DeAPIWebQueryOption | undefined,
  query: string | undefined,
): unknown {
  if (value === true && query !== undefined) return { query };
  return value;
}

/** Drops `undefined` and `false` values so the body carries only what is set. */
function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(
      ([, value]) => value !== undefined && value !== false,
    ),
  );
}

async function postWeb(
  config: DeAPIWebToolsConfig,
  path: string,
  body: Record<string, unknown>,
  abortSignal: AbortSignal | undefined,
): Promise<DeAPIWebToolResult> {
  const baseFetch = config.fetch ?? globalThis.fetch;
  // Never follow a redirect with the key attached.
  const fetch: FetchFunction = (input, init) =>
    baseFetch(input, { ...init, redirect: 'manual' });

  try {
    const { value } = await guardRetries(() =>
      postJsonToApi({
        url: `${DEAPI_WEB_BASE_URL}${path}`,
        headers: combineHeaders(config.headers(), {
          Accept: 'application/json',
        }),
        body,
        failedResponseHandler: webFailedResponseHandler,
        successfulResponseHandler: createJsonResponseHandler(webResponseSchema),
        abortSignal,
        fetch,
      }),
    );
    return {
      ...(value.request_id != null ? { requestId: value.request_id } : {}),
      cost: value.cost,
      results: value.results as DeAPIWebPage[],
    };
  } catch (error) {
    if (APICallError.isInstance(error) && error.statusCode === 404) {
      throw new APICallError({
        message: DEAPI_WEB_NOT_AVAILABLE_MESSAGE,
        url: error.url,
        requestBodyValues: error.requestBodyValues,
        statusCode: error.statusCode,
        responseHeaders: error.responseHeaders,
        responseBody: error.responseBody,
        cause: error,
        isRetryable: false,
        data: error.data,
      });
    }
    throw error;
  }
}

/**
 * AI SDK tool that searches the web with deAPI (`POST /web/search` on the
 * native API) and returns ranked results with their `cost`. The model chooses
 * the query and the filters; the settings that change the price (`mode`,
 * `limit`, `include`) are yours.
 */
export function createDeAPIWebSearchTool(
  config: DeAPIWebToolsConfig,
  options: DeAPIWebSearchToolOptions = {},
): Tool<DeAPIWebSearchInput, DeAPIWebToolResult> {
  const include = options.include ?? { excerpts: true };
  return tool({
    description:
      'Search the web for current information. Returns ranked pages with their URL, title and the passages most relevant to the query. Use it for facts that may have changed or that you do not know.',
    inputSchema: webSearchInputSchema,
    execute: (input, { abortSignal }) => {
      const includeBody = compact({
        text: textOption(include.text),
        excerpts: queryOption(include.excerpts, input.query),
        summary: queryOption(include.summary, input.query),
        freshness_hours: include.freshnessHours,
      });
      return postWeb(
        config,
        '/web/search',
        compact({
          query: input.query,
          goal: input.goal,
          mode: options.mode,
          limit: options.limit,
          only_domains: options.onlyDomains ?? input.onlyDomains,
          skip_domains: options.skipDomains ?? input.skipDomains,
          published_after: input.publishedAfter,
          published_before: input.publishedBefore,
          country: options.country,
          include: Object.keys(includeBody).length > 0 ? includeBody : undefined,
        }),
        abortSignal,
      );
    },
  });
}

/**
 * AI SDK tool that reads known pages with deAPI (`POST /web/contents` on the
 * native API). Each page comes back with its own `status`; pages that could
 * not be read are kept (with `reason` when deAPI gives one) and not charged.
 */
export function createDeAPIWebContentsTool(
  config: DeAPIWebToolsConfig,
  options: DeAPIWebContentsToolOptions = {},
): Tool<DeAPIWebContentsInput, DeAPIWebToolResult> {
  const nothingRequested =
    options.text === undefined &&
    options.excerpts === undefined &&
    options.summary === undefined;
  const text = nothingRequested ? true : options.text;
  return tool({
    description:
      'Read web pages by URL. Returns the content of each page with a status; pages that could not be read say why.',
    inputSchema: webContentsInputSchema,
    execute: (input, { abortSignal }) =>
      postWeb(
        config,
        '/web/contents',
        compact({
          urls: input.urls,
          text: textOption(text),
          excerpts: queryOption(options.excerpts, input.query),
          summary: queryOption(options.summary, input.query),
          freshness_hours: options.freshnessHours,
        }),
        abortSignal,
      ),
  });
}
