import { getErrorStatus } from 'app-commons/apiError';

// "Not found" statuses: input validation (plain Error, no status), 400/404,
// and a GraphQL error on HTTP 200. Anything else (429, 5xx, network) is a
// failed load the user can retry.
const NOT_FOUND_STATUSES = new Set([200, 400, 404]);

export function isLoadFailure(error: unknown): boolean {
  if (!error) return false;
  const status = getErrorStatus(error);
  if (status !== undefined) return !NOT_FOUND_STATUSES.has(status);
  return error instanceof TypeError;
}
