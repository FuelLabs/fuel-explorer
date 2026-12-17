import {
  ApiError,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  getErrorStatus,
  getRetryWaitMs,
  parseRetryAfter,
  shouldRetryQuery,
} from './apiError';

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-12-02T13:00:00Z');

  it('reads delta-seconds', () => {
    expect(parseRetryAfter('5', now)).toBe(5000);
  });

  it('reads an HTTP date', () => {
    expect(parseRetryAfter('Wed, 02 Dec 2026 13:00:10 GMT', now)).toBe(10_000);
  });

  it('caps a huge wait at 5 minutes', () => {
    expect(parseRetryAfter('86400', now)).toBe(5 * 60 * 1000);
  });

  it.each([null, undefined, '', '0', 'soon', 'Wed, 02 Dec 2026 12:00:00 GMT'])(
    'ignores %p',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});

describe('ApiError', () => {
  it('keeps the status and sets retryAt from retryAfterMs', () => {
    const error = new ApiError(429, 'Too many requests', {
      retryAfterMs: 3000,
      now: 1000,
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(429);
    expect(error.retryAt).toBe(4000);
    expect(getRetryWaitMs(error, 2000)).toBe(2000);
    expect(getRetryWaitMs(error, 5000)).toBe(0);
  });

  it('waits a default cooldown on a 429 without Retry-After', () => {
    const error = new ApiError(429, 'Too many requests', { now: 1000 });
    expect(error.retryAt).toBe(1000 + DEFAULT_RATE_LIMIT_COOLDOWN_MS);
  });

  it('has no wait without Retry-After', () => {
    expect(getRetryWaitMs(new ApiError(500, 'boom'))).toBe(0);
    expect(getRetryWaitMs(new Error('boom'))).toBe(0);
  });
});

describe('getErrorStatus', () => {
  it('reads ApiError and status-shaped errors', () => {
    expect(getErrorStatus(new ApiError(504, 'x'))).toBe(504);
    expect(getErrorStatus({ status: 429 })).toBe(429);
    expect(getErrorStatus(new Error('x'))).toBeUndefined();
    expect(getErrorStatus(null)).toBeUndefined();
  });
});

describe('shouldRetryQuery', () => {
  it.each([400, 404, 429, 499])('never retries a %i', (status) => {
    expect(shouldRetryQuery(0, new ApiError(status, 'x'))).toBe(false);
  });

  it('never retries a 429 carried by a non-ApiError', () => {
    expect(shouldRetryQuery(0, { status: 429 })).toBe(false);
  });

  it('retries 5xx and network errors up to twice', () => {
    for (const error of [new ApiError(504, 'x'), new TypeError('fetch')]) {
      expect(shouldRetryQuery(0, error)).toBe(true);
      expect(shouldRetryQuery(1, error)).toBe(true);
      expect(shouldRetryQuery(2, error)).toBe(false);
    }
  });
});
