/**
 * Shared HTTP client for the dashboard.
 *
 * All stores go through `apiFetch` so JSON parsing, error shaping, and
 * `Content-Type` handling live in one place instead of being hand-rolled
 * in every store. Stores that want to silently ignore read failures wrap
 * the call in a local try/catch — the pattern is short enough that a
 * separate "silent" variant would just be noise.
 */

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Fetch a JSON response from the dashboard API. Throws `ApiError` on
 * non-2xx responses, using the server's `{ error: string }` body when
 * available.
 *
 * Automatically adds `Content-Type: application/json` when `init.body`
 * is set, so callers can write `apiFetch('/x', { method: 'POST', body })`
 * without repeating the header.
 */
export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.body && !('Content-Type' in headers)) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new ApiError(res.status, err.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}
