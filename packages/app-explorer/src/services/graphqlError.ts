import { ApiError, parseRetryAfter } from 'app-commons/apiError';
import { ClientError } from 'graphql-request';

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  408: 'Request timed out',
  429: 'Too many requests, please slow down',
  500: 'Internal server error',
  502: 'Bad gateway',
  503: 'Service unavailable',
  504: 'Gateway timeout',
};

const MAX_MESSAGE_LENGTH = 200;

const shorten = (message: string) =>
  message.length > MAX_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : message;

const readHeader = (headers: unknown, name: string): string | null => {
  if (headers && typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  return null;
};

// instanceof alone misses a ClientError from a second copy of graphql-request.
const isClientError = (error: unknown): error is ClientError =>
  error instanceof ClientError ||
  (error instanceof Error &&
    typeof (error as ClientError).response?.status === 'number' &&
    'request' in error);

// ClientError's message is `${msg}: ${JSON.stringify({ response, request })}`.
export function toApiError(error: unknown, operationName?: string): unknown {
  if (!isClientError(error)) return error;

  const { response } = error;
  const status = response.status;
  const firstGraphQLMessage = response.errors?.[0]?.message;
  // A 429 or 504 from nginx comes back as an HTML page, never a GraphQL error.
  const isHttpFailure = status >= 400;
  const message =
    (!isHttpFailure || status === 400 || status === 422) && firstGraphQLMessage
      ? firstGraphQLMessage
      : (STATUS_TEXT[status] ?? `Request failed (HTTP ${status})`);

  console.error(
    `GraphQL ${operationName ?? 'request'} failed (HTTP ${status})`,
    { response: error.response, request: error.request },
  );

  return new ApiError(status, shorten(message), {
    retryAfterMs: parseRetryAfter(
      readHeader((response as { headers?: unknown }).headers, 'retry-after'),
    ),
  });
}

export const apiErrorWrapper = async <T>(
  action: (requestHeaders?: Record<string, string>) => Promise<T>,
  operationName: string,
): Promise<T> => {
  try {
    return await action();
  } catch (error) {
    throw toApiError(error, operationName);
  }
};
