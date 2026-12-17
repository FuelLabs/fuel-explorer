import { ApiError } from 'app-commons/apiError';
import { ClientError } from 'graphql-request';
import { apiErrorWrapper, toApiError } from './graphqlError';

const makeClientError = (
  response: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  new ClientError(
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
    { ...response, headers: new Headers(headers) } as any,
    { query: 'query balances { balances { nodes { amount } } }' },
  );

describe('toApiError', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => consoleError.mockRestore());

  it('turns an nginx 429 into a short ApiError with Retry-After', () => {
    const raw = makeClientError(
      { status: 429, error: '<html>429 Too Many Requests</html>' },
      { 'Retry-After': '7' },
    );
    expect(raw.message).toContain('{'); // the JSON dump we must not show

    const before = Date.now();
    const error = toApiError(raw, 'balances') as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(429);
    expect(error.message).toBe('Too many requests, please slow down');
    expect(error.retryAt).toBeGreaterThanOrEqual(before + 7000);
    // The full details still go to the console.
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('balances'),
      expect.objectContaining({ response: raw.response }),
    );
  });

  it('uses the HTTP status text for a 504', () => {
    const error = toApiError(
      makeClientError({ status: 504, error: '<html>504</html>' }),
    ) as ApiError;
    expect(error.status).toBe(504);
    expect(error.message).toBe('Gateway timeout');
    expect(error.retryAt).toBeUndefined();
  });

  it('uses the first GraphQL error message on a 200', () => {
    const error = toApiError(
      makeClientError({
        status: 200,
        errors: [{ message: 'Invalid address' }, { message: 'second' }],
      }),
    ) as ApiError;
    expect(error.status).toBe(200);
    expect(error.message).toBe('Invalid address');
  });

  it('truncates a very long GraphQL message', () => {
    const error = toApiError(
      makeClientError({ status: 200, errors: [{ message: 'x'.repeat(500) }] }),
    ) as ApiError;
    expect(error.message.length).toBeLessThanOrEqual(200);
  });

  it('falls back to the status code for an unknown status', () => {
    const error = toApiError(makeClientError({ status: 418 })) as ApiError;
    expect(error.message).toBe('Request failed (HTTP 418)');
  });

  it('passes other errors through unchanged', () => {
    const network = new TypeError('Failed to fetch');
    expect(toApiError(network)).toBe(network);
  });
});

describe('apiErrorWrapper', () => {
  it('returns the result on success', async () => {
    await expect(apiErrorWrapper(async () => 42, 'op')).resolves.toBe(42);
  });

  it('rethrows a ClientError as ApiError', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      apiErrorWrapper(async () => {
        throw makeClientError({ status: 429 });
      }, 'balances'),
    ).rejects.toMatchObject({ name: 'ApiError', status: 429 });
  });
});
