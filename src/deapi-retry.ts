import { APICallError } from '@ai-sdk/provider';

/**
 * True for a 429 that means "no balance", not "slow down": the OpenAI-shaped
 * `insufficient_quota` (code or type), the native `insufficient_balance` code,
 * or a message saying so.
 */
function isOutOfBalance(error: APICallError): boolean {
  const body = error.data as
    | { code?: unknown; error?: { code?: unknown; type?: unknown } }
    | undefined;
  const codes = [body?.code, body?.error?.code, body?.error?.type];
  return (
    codes.includes('insufficient_quota') ||
    codes.includes('insufficient_balance') ||
    /insufficient (?:balance|quota)|not enough balance/i.test(error.message)
  );
}

/**
 * deAPI does not deduplicate billed calls (chat, web search): a retried
 * request is a new, billed one, even when the first attempt failed after the
 * work was done. So a failed call stays retryable by the AI SDK only when it
 * was certainly not served: a 429 rate limit. 5xx answers, timeouts and
 * network errors, and a 429 for missing balance, are marked not retryable.
 */
export function withoutBilledRetries(error: unknown): unknown {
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

/** Runs a billed call, applying {@link withoutBilledRetries} to its error. */
export async function guardRetries<T>(call: () => PromiseLike<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw withoutBilledRetries(error);
  }
}
