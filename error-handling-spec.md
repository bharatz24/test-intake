# Error Handling Spec

**Stack:** React (frontend) · Node.js (API) · PostgreSQL (database) · Claude API (AI calls)
**Applies to:** all developers and AI coding agents (Claude Code) working in this repo.
**Status:** v1.0 — Dec 5, 2026

---

## 1. Principles

1. **Never fail silently.** Every error is either handled, or logged and returned.
2. **Users see plain language; logs see details.** No stack traces, SQL, or internal codes in the UI.
3. **One error format everywhere.** Every API error uses the envelope in Section 2.
4. **Every request is traceable.** A `requestId` connects the browser, the API log, and the database log.
5. **Retry only what is safe to retry.** Never auto-retry a payment, bind, or other non-idempotent write without an idempotency key.
6. **No sensitive data in logs or errors.** No passwords, tokens, SSNs, card numbers, or full medical/claim details.

---

## 2. Standard API error response

Every non-2xx response from the Node API returns this JSON body:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Please correct the highlighted fields.",
    "details": [{ "field": "effectiveDate", "issue": "Must be today or later." }],
    "requestId": "req_8f3a2c1e",
    "retryable": false
  }
}
```

| Field       | Rule                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `code`      | UPPER_SNAKE_CASE, from the catalog in Section 3. Frontend logic switches on this, never on `message`. |
| `message`   | Safe to show the user as-is.                                                                          |
| `details`   | Optional. Field-level problems for forms.                                                             |
| `requestId` | Always present. Same value as the `X-Request-Id` response header.                                     |
| `retryable` | `true` only if the client may safely retry the same request.                                          |

---

## 3. Error code catalog

| Code                      | HTTP | Meaning                                                               | Retryable                |
| ------------------------- | ---- | --------------------------------------------------------------------- | ------------------------ |
| `VALIDATION_FAILED`       | 400  | Input failed validation                                               | No                       |
| `UNAUTHENTICATED`         | 401  | Not logged in / token expired                                         | No (re-login)            |
| `FORBIDDEN`               | 403  | Logged in, but not allowed                                            | No                       |
| `NOT_FOUND`               | 404  | Record doesn't exist or isn't visible to this user                    | No                       |
| `CONFLICT`                | 409  | Duplicate or stale record (e.g. edited by someone else)               | No                       |
| `BUSINESS_RULE_VIOLATION` | 422  | Valid input, but breaks a rule (e.g. retro date after effective date) | No                       |
| `RATE_LIMITED`            | 429  | Too many requests                                                     | Yes, after `Retry-After` |
| `UPSTREAM_TIMEOUT`        | 504  | A dependency (Claude API, carrier API) timed out                      | Yes                      |
| `UPSTREAM_UNAVAILABLE`    | 503  | A dependency is down or overloaded                                    | Yes                      |
| `DATABASE_UNAVAILABLE`    | 503  | Cannot reach Postgres / pool exhausted                                | Yes                      |
| `INTERNAL_ERROR`          | 500  | Unexpected bug                                                        | No                       |

New codes are added here first, then used in code.

---

## 4. Node.js API

### 4.1 Error classes

All thrown errors extend one base class:

```js
class AppError extends Error {
  constructor(code, httpStatus, message, { details, retryable = false, cause } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.retryable = retryable;
    this.cause = cause; // original error, for logs only
  }
}

class ValidationError extends AppError {
  constructor(details) {
    super('VALIDATION_FAILED', 400, 'Please correct the highlighted fields.', { details });
  }
}
// NotFoundError, ConflictError, BusinessRuleError, UpstreamTimeoutError, ...
```

Rule: code throws `AppError` subclasses. Raw strings (`throw 'bad'`) and bare `new Error()` for expected conditions are not allowed.

### 4.2 Request ID

- Middleware assigns `req.id` from the incoming `X-Request-Id` header, or generates one.
- It is returned in the `X-Request-Id` response header and in every error body.
- Every log line for that request includes it.

### 4.3 Central error handler

One error middleware, registered last, is the only place that sends error responses:

```js
app.use((err, req, res, next) => {
  const known = err instanceof AppError;
  const status = known ? err.httpStatus : 500;

  logger[status >= 500 ? 'error' : 'warn']({
    requestId: req.id,
    code: known ? err.code : 'INTERNAL_ERROR',
    status,
    path: req.path,
    userId: req.user?.id,
    err: { message: err.message, stack: err.stack, cause: err.cause?.message },
  });

  res.status(status).json({
    error: {
      code: known ? err.code : 'INTERNAL_ERROR',
      message: known ? err.message : 'Something went wrong. Please try again or contact support.',
      details: known ? err.details : undefined,
      requestId: req.id,
      retryable: known ? err.retryable : false,
    },
  });
});
```

### 4.4 Async routes

- Every async route handler is wrapped (or uses a framework that forwards rejected promises) so errors reach the central handler.
- `process.on('unhandledRejection')` and `process.on('uncaughtException')` log the error and exit; the process manager restarts the service. Never keep running in an unknown state.

### 4.5 Validation

- Validate every request body, query and param at the route edge with a schema library (e.g. Zod or Joi).
- Convert schema errors into `ValidationError` with field-level `details`.
- Never trust frontend validation alone.

### 4.6 Timeouts for outbound calls

Every outbound HTTP call has an explicit timeout. No default/infinite timeouts.

| Dependency                 | Timeout       | Retries                               |
| -------------------------- | ------------- | ------------------------------------- |
| Internal services          | 10 s          | 2 (GET only)                          |
| Carrier / third-party APIs | 30 s          | 2 (GET only, or with idempotency key) |
| Claude API                 | See Section 6 | See Section 6                         |

---

## 5. PostgreSQL

### 5.1 Connection pool

- Use one shared `pg` Pool per service; set `max`, `idleTimeoutMillis`, and `connectionTimeoutMillis` (5 s).
- Pool connect failure → `DATABASE_UNAVAILABLE` (503, retryable).
- Set `statement_timeout` (e.g. 15 s for API requests) so a slow query cannot hang a request.
- Always release clients in a `finally` block.

### 5.2 Transactions

```js
const client = await pool.connect();
try {
  await client.query('BEGIN');
  // ... work ...
  await client.query('COMMIT');
} catch (err) {
  await client.query('ROLLBACK');
  throw mapPgError(err);
} finally {
  client.release();
}
```

Any multi-step write (e.g. create policy + create invoice + log transaction) runs in one transaction.

### 5.3 Mapping Postgres errors

`mapPgError` translates Postgres SQLSTATE codes. Raw SQL errors never reach the client.

| SQLSTATE      | Name                               | Maps to                                          |
| ------------- | ---------------------------------- | ------------------------------------------------ |
| `23505`       | unique_violation                   | `CONFLICT` 409 ("This record already exists.")   |
| `23503`       | foreign_key_violation              | `VALIDATION_FAILED` 400 or `CONFLICT` 409        |
| `23502`       | not_null_violation                 | `VALIDATION_FAILED` 400                          |
| `23514`       | check_violation                    | `BUSINESS_RULE_VIOLATION` 422                    |
| `40001`       | serialization_failure              | Retry transaction up to 3 times, then `CONFLICT` |
| `40P01`       | deadlock_detected                  | Retry transaction up to 3 times, then `CONFLICT` |
| `57014`       | query_canceled (statement timeout) | `UPSTREAM_TIMEOUT` 504                           |
| `53300`       | too_many_connections               | `DATABASE_UNAVAILABLE` 503                       |
| `08xxx`       | connection exceptions              | `DATABASE_UNAVAILABLE` 503                       |
| anything else | —                                  | `INTERNAL_ERROR` 500                             |

### 5.4 Rules

- Parameterized queries only. No string-built SQL.
- Log the constraint name and table on DB errors; never log full row values.
- Concurrent edits on important records (policies, payments) use an `updated_at` or `version` check; a mismatch returns `CONFLICT`.

---

## 6. Claude API calls

Learned from the Dec 5, 2026 incident: six Sonnet requests (27K input tokens, 25–60 s each) ended in **Error 499** because the client closed the connection before the response finished.

### 6.1 Rules

1. **Never call the Claude API directly from the browser.** Calls go through the Node API.
2. **Use streaming** for any request that can produce more than ~1,000 output tokens. Streaming keeps the connection active while Claude writes.
3. **Timeouts:** set the SDK timeout to at least **120 s** for non-streaming calls. Make sure every layer in front of the call (load balancer, reverse proxy, serverless function limit) allows at least as long.
4. **Long jobs go to a background worker.** If a call can exceed the hosting platform's request limit, the API returns `202 Accepted` with a `jobId`; the frontend polls or subscribes for the result.
5. **Set `max_tokens`** to what the feature actually needs.
6. **Retries:** retry only on `429`, `500`, `529` (overloaded) and network timeouts. Use exponential backoff with jitter (1 s, 2 s, 4 s; max 3 attempts) and honor `retry-after`. The official SDK does this when `maxRetries` is set.
7. **Do not retry** `400` (bad request), `401`/`403` (key or permission problem), or `402`/billing errors. Log and alert instead.
8. **Do not loop.** The same failing request must not be resent indefinitely; after max retries return `UPSTREAM_TIMEOUT` or `UPSTREAM_UNAVAILABLE`.
9. **Log usage:** for every call log `requestId`, model, input/output tokens, latency, stop reason, and the Anthropic `request-id` response header.

### 6.2 Error mapping

| Claude API result                | Our response                                       |
| -------------------------------- | -------------------------------------------------- |
| Timeout / client abort           | `UPSTREAM_TIMEOUT` 504, retryable                  |
| `429` rate limit                 | `RATE_LIMITED` 429, retryable                      |
| `500`, `529` overloaded          | `UPSTREAM_UNAVAILABLE` 503, retryable              |
| Credit balance too low / billing | `UPSTREAM_UNAVAILABLE` 503 + **alert ops**         |
| `400` invalid request            | `INTERNAL_ERROR` 500 (our bug) + log full error    |
| `stop_reason: "max_tokens"`      | Treat as incomplete; do not save as a final result |

---

## 7. React frontend

### 7.1 One API client

All requests go through a single wrapper (e.g. `apiClient.js`) that:

- Adds `X-Request-Id` and auth headers.
- Sets a timeout with `AbortController` (default 30 s; longer only for documented endpoints).
- Parses the Section 2 error envelope into an `ApiError` object with `code`, `message`, `details`, `requestId`, `retryable`.
- On `UNAUTHENTICATED`, clears the session and redirects to login.
- Retries only when `retryable: true`, max 2 times with backoff, and only for GET requests.

### 7.2 What the user sees

| Situation                 | UI                                                                           |
| ------------------------- | ---------------------------------------------------------------------------- |
| `VALIDATION_FAILED`       | Show each `details` message under its field; focus the first invalid field   |
| `CONFLICT`                | Banner: "This record was changed by someone else. Reload to see the latest." |
| `BUSINESS_RULE_VIOLATION` | Inline message near the action, using `message`                              |
| Retryable errors          | Banner with a **Try again** button                                           |
| `INTERNAL_ERROR`          | "Something went wrong. Reference: {requestId}" with a contact-support link   |
| Network offline           | "You appear to be offline. Your changes have not been saved."                |

- Always show the `requestId` on unexpected errors so users can report it.
- Never show `err.stack`, SQL, or raw API text.
- Disable submit buttons while a request is in flight to prevent double submits.
- Long AI actions show a progress state ("Generating summary… this can take up to a minute") instead of a frozen screen.

### 7.3 Error boundaries

- Wrap the app root and each major route in a React Error Boundary.
- The fallback shows a friendly message, the `requestId` if known, and a **Reload** button.
- The boundary reports the error (with component stack) to the logging service.

### 7.4 Forms

- Client-side validation mirrors the server schema for fast feedback, but the server is the authority.
- Preserve user input after an error. Never clear a form because a submit failed.

---

## 8. Logging and alerts

### 8.1 Log format

Structured JSON logs (e.g. pino). Every error log includes: `timestamp`, `level`, `requestId`, `code`, `status`, `path`, `userId` (ID only), `message`, `stack` (server only).

### 8.2 Levels

| Level   | Use for                                                            |
| ------- | ------------------------------------------------------------------ |
| `error` | 5xx, unexpected exceptions, failed background jobs                 |
| `warn`  | 4xx that may indicate abuse or bugs (repeated 401/403, 409 spikes) |
| `info`  | Normal business events (policy bound, payment received)            |
| `debug` | Local development only                                             |

### 8.3 Alerts

Alert ops immediately on:

- Any Claude API billing / credit error
- 5xx rate above 2% over 5 minutes
- Database unavailable
- Background job failed after all retries
- The same `requestId` pattern retried more than 5 times (loop detection)

---

## 9. Payments and other money-moving actions

- Every payment, refund, bind, or endorsement request carries an **idempotency key** generated by the client.
- The server stores the key and returns the original result for a repeat request instead of acting twice.
- On timeout, the client shows "We're checking the status of your payment" and checks status; it never resubmits blindly.

---

## 10. Testing checklist

Every feature PR confirms:

- [ ] Invalid input returns `VALIDATION_FAILED` with field details
- [ ] Unauthorized access returns `FORBIDDEN` / `NOT_FOUND`, not data
- [ ] Duplicate insert returns `CONFLICT`, not 500
- [ ] Database down returns `DATABASE_UNAVAILABLE` and the UI shows a retry option
- [ ] Outbound call timeout is set and tested
- [ ] Claude API calls stream or run as background jobs if they can exceed 30 s
- [ ] No stack traces, SQL, or secrets in any client response
- [ ] Error logs include `requestId`
- [ ] React screen survives a thrown render error (error boundary)

---

## 11. For AI coding agents (Claude Code)

When writing or changing code in this repo:

1. Follow this spec; do not invent new error formats or codes.
2. Add any new error code to Section 3 in the same change.
3. When fixing a bug caused by an unhandled error, also add the matching test from Section 10.
4. Flag any existing code that violates this spec instead of copying its pattern.
