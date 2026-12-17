export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5000;

// `message` is shown in the UI. `retryAt` is epoch ms.
export class ApiError extends Error {
  status: number;
  retryAt?: number;

  constructor(
    status: number,
    message: string,
    options: { retryAfterMs?: number; now?: number } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    // nginx's limit_req 429 has no Retry-After, and a cross-origin one is
    // unreadable without Access-Control-Expose-Headers.
    const retryAfterMs =
      options.retryAfterMs ??
      (status === 429 ? DEFAULT_RATE_LIMIT_COOLDOWN_MS : undefined);
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      this.retryAt = (options.now ?? Date.now()) + retryAfterMs;
    }
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;

export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  const ms = date - now;
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

export function getErrorStatus(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.status;
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

export function getRetryWaitMs(
  error: unknown,
  now: number = Date.now(),
): number {
  if (!(error instanceof ApiError) || error.retryAt === undefined) return 0;
  return Math.max(0, error.retryAt - now);
}

// A 4xx (429 included) won't succeed on retry and only adds load.
export function shouldRetryQuery(
  failureCount: number,
  error: unknown,
  maxRetries = 2,
): boolean {
  const status = getErrorStatus(error);
  if (status !== undefined && status >= 400 && status < 500) return false;
  return failureCount < maxRetries;
}
