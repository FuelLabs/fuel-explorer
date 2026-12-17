import { ApiError } from 'app-commons/apiError';
import { isLoadFailure } from './isLoadFailure';

describe('isLoadFailure', () => {
  it.each([429, 500, 502, 504])('is a failure for HTTP %i', (status) => {
    expect(isLoadFailure(new ApiError(status, 'x'))).toBe(true);
  });

  it('is a failure for a network error', () => {
    expect(isLoadFailure(new TypeError('Failed to fetch'))).toBe(true);
  });

  it.each([200, 400, 404])('is "not found" for HTTP %i', (status) => {
    expect(isLoadFailure(new ApiError(status, 'x'))).toBe(false);
  });

  it('is "not found" for input validation and no error', () => {
    expect(isLoadFailure(new Error('Invalid block input'))).toBe(false);
    expect(isLoadFailure(null)).toBe(false);
  });
});
