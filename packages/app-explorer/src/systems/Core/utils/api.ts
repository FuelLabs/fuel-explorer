import { ApiError, parseRetryAfter } from 'app-commons/apiError';

export { ApiError };

type Options = {
  cache?: RequestCache;
};

const request = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(url, init);

  if (res.ok) {
    return res.json();
  }

  if (res.status === 429) {
    // nginx sends an HTML body with a 429.
    throw new ApiError(429, 'Too many requests, please slow down', {
      retryAfterMs: parseRetryAfter(res.headers?.get('retry-after')),
    });
  }

  const body = await res.text();
  let message = res.statusText;
  try {
    message = JSON.parse(body).message ?? message;
  } catch {}
  throw new ApiError(res.status, message, {
    retryAfterMs: parseRetryAfter(res.headers?.get('retry-after')),
  });
};

export const api = {
  get: request,
  post: async <TData, TBody>(url: string, body: TBody, options?: Options) => {
    return request<TData>(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      cache: options?.cache,
      body: JSON.stringify(body),
    });
  },
};
