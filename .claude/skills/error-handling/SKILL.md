---
name: error-handling
description: Use when writing or changing any code that throws, catches, returns, logs or displays an error in this repo — Node API error classes and middleware, the API error envelope and error codes, PostgreSQL error mapping and transactions, Claude API timeouts/retries/streaming, React API client, error boundaries and error UI, logging and alerts, and payment idempotency. Use it whenever you write a catch block or add an error code.
---

# Error Handling

## Overview

This skill applies `error-handling-spec.md` (v1.0) at the repo root. **The spec is the source of truth.**
If this skill and the spec disagree, follow the spec and fix this file in the same change.

Stack: React (frontend) · Node.js (API) · PostgreSQL · Claude API.

Errors cross four boundaries: database/upstream → Node API → HTTP → React → user. At each boundary:
**normalise** the error into a known shape, **log it once** with the `requestId`, and **show** the user
a plain message that says what to do next.

## When to use

- Adding or changing an API route, middleware, service, or background job
- Writing any `try/catch`, `.catch()`, `throw`, or error response
- Adding a new error code
- Writing SQL, transactions, or database access
- Calling the Claude API or any third-party API
- Building React screens, forms, data fetching, or error states
- Reviewing a PR for spec compliance

Not for: business validation rules themselves (what is valid), only how failures are reported.

## Core principles (spec §1)

1. **Never fail silently.** Every error is handled, or logged and returned. No empty `catch {}`.
2. **Users see plain language; logs see details.** No stack traces, SQL, or internal codes in the UI.
3. **One error format everywhere** — the envelope below.
4. **Every request is traceable** via `requestId` (browser → API log → DB log).
5. **Retry only what is safe to retry.** No auto-retry of non-idempotent writes without an idempotency key.
6. **No sensitive data in logs or errors** — no passwords, tokens, SSNs, card numbers, full medical/claim details.

## The error envelope (spec §2)

Every non-2xx response from the Node API:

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

- `code` — UPPER_SNAKE_CASE from the catalog. Frontend logic switches on `code`, never on `message`.
- `message` — safe to show the user as-is.
- `details` — optional, field-level problems for forms.
- `requestId` — always present; equals the `X-Request-Id` response header.
- `retryable` — `true` only if the client may safely retry the same request.

## Error code catalog (spec §3)

<!-- spec-review:catalog:start — CI fails if this table drifts from error-handling-spec.md §3 -->
| Code                      | HTTP | Retryable                |
| ------------------------- | ---- | ------------------------ |
| `VALIDATION_FAILED`       | 400  | No                       |
| `UNAUTHENTICATED`         | 401  | No (re-login)            |
| `FORBIDDEN`               | 403  | No                       |
| `NOT_FOUND`               | 404  | No                       |
| `CONFLICT`                | 409  | No                       |
| `BUSINESS_RULE_VIOLATION` | 422  | No                       |
| `RATE_LIMITED`            | 429  | Yes, after `Retry-After` |
| `UPSTREAM_TIMEOUT`        | 504  | Yes                      |
| `UPSTREAM_UNAVAILABLE`    | 503  | Yes                      |
| `DATABASE_UNAVAILABLE`    | 503  | Yes                      |
| `INTERNAL_ERROR`          | 500  | No                       |
<!-- spec-review:catalog:end -->

**Do not invent codes.** A new code goes into spec §3 first, then this table, then code — in the same change.

## Rules by layer

### Node.js API (spec §4)

| Rule | Do | Don't |
| ---- | -- | ----- |
| Error classes | Throw `AppError` subclasses (`ValidationError`, `NotFoundError`, …) | `throw 'bad'`, bare `new Error()` for expected conditions |
| Request ID | Middleware sets `req.id` from `X-Request-Id` or generates one; echo in header + body + every log | Log lines without `requestId` |
| Central handler | One error middleware, registered last, is the **only** place that sends error responses | `res.status(500).json(...)` scattered in routes |
| Async routes | Wrap handlers (or use Express 5) so rejections reach the handler | Unawaited promises, swallowed rejections |
| Process | `unhandledRejection` / `uncaughtException` → log and **exit** | Keep running in an unknown state |
| Validation | Schema (Zod/Joi) at the route edge → `ValidationError` with field `details` | Trusting frontend validation |
| Outbound calls | Explicit timeout: internal 10 s, third-party 30 s; retries GET-only (or with idempotency key), max 2 | Default/infinite timeouts |

### PostgreSQL (spec §5)

- One shared `pg` Pool per service with `max`, `idleTimeoutMillis`, `connectionTimeoutMillis: 5000`.
- Set `statement_timeout` (e.g. 15 s for API requests).
- Multi-step writes run in **one transaction**: `BEGIN` → work → `COMMIT`; `catch` → `ROLLBACK` + `throw mapPgError(err)`; `finally` → `client.release()`.
- **Parameterized queries only.** No template-literal or concatenated SQL.
- Raw SQL errors never reach the client. `mapPgError`:

| SQLSTATE | Maps to |
| -------- | ------- |
| `23505` unique_violation | `CONFLICT` 409 |
| `23503` foreign_key_violation | `VALIDATION_FAILED` 400 or `CONFLICT` 409 |
| `23502` not_null_violation | `VALIDATION_FAILED` 400 |
| `23514` check_violation | `BUSINESS_RULE_VIOLATION` 422 |
| `40001`, `40P01` | retry transaction up to 3×, then `CONFLICT` |
| `57014` statement timeout | `UPSTREAM_TIMEOUT` 504 |
| `53300`, `08xxx` | `DATABASE_UNAVAILABLE` 503 |
| anything else | `INTERNAL_ERROR` 500 |

- Log constraint name and table; never full row values.

### Claude API (spec §6)

- **Never call the Claude API from the browser.** Only the Node API calls it.
- **Stream** any request that can exceed ~1,000 output tokens.
- Non-streaming SDK timeout **≥ 120 s**, and every layer in front (proxy, LB, serverless limit) allows at least as long.
- If a call can exceed the platform request limit → background job: return `202 Accepted` + `jobId`; frontend polls/subscribes.
- Set `max_tokens` to what the feature needs.
- Retry only `429`, `500`, `529`, network timeouts — backoff with jitter (1 s, 2 s, 4 s), max 3 attempts, honor `retry-after` (SDK `maxRetries`).
- **Never retry** `400`, `401`/`403`, `402`/billing. Log and alert.
- No loops: after max retries return `UPSTREAM_TIMEOUT` / `UPSTREAM_UNAVAILABLE`.
- Log per call: `requestId`, model, input/output tokens, latency, stop reason, Anthropic `request-id` header.

| Claude result | Our response |
| ------------- | ------------ |
| Timeout / client abort | `UPSTREAM_TIMEOUT` 504, retryable |
| `429` | `RATE_LIMITED` 429, retryable |
| `500`, `529` | `UPSTREAM_UNAVAILABLE` 503, retryable |
| Billing / credit | `UPSTREAM_UNAVAILABLE` 503 + **alert ops** |
| `400` | `INTERNAL_ERROR` 500 (our bug) + log full error |
| `stop_reason: "max_tokens"` | Incomplete — do not save as final result |

### React frontend (spec §7)

- **One API client** (`apiClient.js`): adds `X-Request-Id` + auth headers; `AbortController` timeout (30 s default); parses the envelope into `ApiError { code, message, details, requestId, retryable }`; `UNAUTHENTICATED` → clear session + redirect to login; retries only `retryable: true` **GET** requests, max 2, with backoff.
- What the user sees:

| Situation | UI |
| --------- | -- |
| `VALIDATION_FAILED` | Each `details` message under its field; focus first invalid field |
| `CONFLICT` | Banner: "This record was changed by someone else. Reload to see the latest." |
| `BUSINESS_RULE_VIOLATION` | Inline message near the action, using `message` |
| Retryable errors | Banner with a **Try again** button |
| `INTERNAL_ERROR` | "Something went wrong. Reference: {requestId}" + contact-support link |
| Offline | "You appear to be offline. Your changes have not been saved." |

- Always show `requestId` on unexpected errors. Never show `err.stack`, SQL, or raw API text.
- Disable submit buttons while a request is in flight. Long AI actions show a progress state.
- Error Boundaries around the app root and each major route; fallback shows a friendly message, the `requestId` if known, and a **Reload** button; boundary reports the error + component stack.
- Forms: client validation mirrors the server schema, server is the authority. **Never clear a form because a submit failed.**

### Logging and alerts (spec §8)

- Structured JSON (e.g. pino). Error logs include `timestamp`, `level`, `requestId`, `code`, `status`, `path`, `userId` (ID only), `message`, `stack` (server only).
- Levels: `error` = 5xx / unexpected / failed jobs · `warn` = suspicious 4xx · `info` = business events · `debug` = local only.
- Alert ops on: Claude billing/credit errors, 5xx > 2% over 5 min, database unavailable, background job failed after all retries, same request retried > 5 times.

### Payments and money-moving actions (spec §9)

- Every payment, refund, bind, or endorsement carries a **client-generated idempotency key**.
- Server stores the key and returns the original result on repeats.
- On timeout: show "We're checking the status of your payment" and poll status — **never resubmit blindly**.

## Templates

Copy-ready, spec-compliant starting points in `templates/` (they are checked by the spec review too):

| File | Spec | Provides |
| ---- | ---- | -------- |
| `templates/backend/errors.js` | §3, §4.1 | `AppError` + one subclass per catalog code |
| `templates/backend/request-id.js` | §4.2 | Request-ID middleware |
| `templates/backend/error-handler.js` | §4.3, §4.4 | Central error middleware, async wrapper, process handlers |
| `templates/backend/db.js` | §5 | Pool config, `withTransaction`, `mapPgError` |
| `templates/backend/claude.js` | §6 | Claude client with timeout/retries, error mapping, usage logging |
| `templates/frontend/apiClient.js` | §7.1 | Single API client + `ApiError` |
| `templates/frontend/ErrorBoundary.jsx` | §7.3 | Error boundary with reload + reference |

## Red flags — stop and fix

| You're about to… | Instead |
| ---------------- | ------- |
| write `catch (e) {}` | Handle it, or log with `requestId` and rethrow |
| `throw 'something'` / `throw new Error('not found')` | `throw new NotFoundError(...)` |
| `res.status(500).json({ message: err.message })` | `next(err)` — let the central handler respond |
| build SQL with `${}` or `+` | Use `$1, $2` parameters |
| call `fetch`/axios with no timeout | Pass `signal: AbortSignal.timeout(ms)` / `timeout` |
| import `@anthropic-ai/sdk` in React | Add a Node API endpoint |
| log `req.body` or a password/token | Log IDs and field names only |
| auto-retry a POST payment | Use an idempotency key and status check |
| use a code not in the catalog | Add it to spec §3 first |
| copy an existing pattern that violates the spec | Flag it in the PR instead (spec §11.4) |

## PR checklist (spec §10)

- [ ] Invalid input returns `VALIDATION_FAILED` with field details
- [ ] Unauthorized access returns `FORBIDDEN` / `NOT_FOUND`, not data
- [ ] Duplicate insert returns `CONFLICT`, not 500
- [ ] Database down returns `DATABASE_UNAVAILABLE` and the UI shows a retry option
- [ ] Outbound call timeout is set and tested
- [ ] Claude API calls stream or run as background jobs if they can exceed 30 s
- [ ] No stack traces, SQL, or secrets in any client response
- [ ] Error logs include `requestId`
- [ ] React screen survives a thrown render error (error boundary)

When fixing a bug caused by an unhandled error, add the matching test from this list (spec §11.3).

## Automated Specification Review

`.github/workflows/spec-review.yml` runs `scripts/spec-review/spec-review.mjs` on every push and pull
request; errors fail the build, warnings show as annotations. If the `ANTHROPIC_API_KEY` repo secret is
set, pull requests also get an AI review of the diff against the spec. Run it locally before pushing:

```bash
node scripts/spec-review/spec-review.mjs            # add --strict to fail on warnings, --json for machine output
node --test scripts/spec-review/spec-review.test.mjs
```

| Rule | Severity | Checks |
| ---- | -------- | ------ |
| `EH000` | error | Skill catalog matches spec §3 |
| `EH001` | error | No `throw` of a raw string |
| `EH002` | error | Error codes used in code exist in the catalog |
| `EH003` | error | No empty `catch` blocks |
| `EH004` | error | No `err.stack` / raw error sent in a response |
| `EH005` | error | No string-built SQL |
| `EH006` | error | No Claude API calls from browser code |
| `EH007` | warning | Outbound `fetch`/axios call has a timeout/signal |
| `EH008` | warning | No sensitive fields in log calls |
| `EH009` | warning | Bare `new Error()` in API code — prefer `AppError` |

Suppress a deliberate exception on the same or previous line, with a reason:
`// spec-review-ignore EH007 -- streaming endpoint, timeout set by proxy`.
