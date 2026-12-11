// Spec §7.1 — the single API client. Every request in the app goes through apiRequest().
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GET_RETRIES = 2;

export class ApiError extends Error {
  constructor({ code, message, details, requestId, retryable = false, status }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
    this.requestId = requestId;
    this.retryable = retryable;
    this.status = status;
  }
}

const OFFLINE_MESSAGE = 'You appear to be offline. Your changes have not been saved.';
const GENERIC_MESSAGE = 'Something went wrong. Please try again or contact support.';

function newRequestId() {
  return `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

async function toApiError(response, requestId) {
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined; // non-JSON body (proxy page, etc.) — fall back to a generic message below
  }
  const e = body && body.error;
  if (e && typeof e.code === 'string') {
    return new ApiError({ ...e, requestId: e.requestId || requestId, status: response.status });
  }
  return new ApiError({
    code: 'INTERNAL_ERROR',
    message: GENERIC_MESSAGE,
    requestId: response.headers.get('X-Request-Id') || requestId,
    retryable: response.status === 503 || response.status === 504,
    status: response.status,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function apiRequest(path, { method = 'GET', body, headers, timeoutMs = DEFAULT_TIMEOUT_MS, getAuthToken, onUnauthenticated } = {}) {
  const isGet = method.toUpperCase() === 'GET';

  for (let attempt = 0; ; attempt++) {
    const requestId = newRequestId();
    let response;
    try {
      response = await fetch(path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Request-Id': requestId,
          ...(getAuthToken ? { Authorization: `Bearer ${getAuthToken()}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const timedOut = err.name === 'TimeoutError';
      const apiErr = new ApiError({
        code: timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
        message: offline ? OFFLINE_MESSAGE : 'We could not reach the server. Please try again.',
        requestId,
        retryable: true,
      });
      if (isGet && attempt < MAX_GET_RETRIES) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw apiErr;
    }

    if (response.ok) {
      return response.status === 204 ? undefined : response.json();
    }

    const apiErr = await toApiError(response, requestId);
    if (apiErr.code === 'UNAUTHENTICATED' && onUnauthenticated) onUnauthenticated(); // clear session + redirect

    // Retry only retryable GETs (never writes), max 2, with backoff; honor Retry-After.
    if (isGet && apiErr.retryable && attempt < MAX_GET_RETRIES) {
      const retryAfter = Number(response.headers.get('Retry-After'));
      await sleep(retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt);
      continue;
    }
    throw apiErr;
  }
}
