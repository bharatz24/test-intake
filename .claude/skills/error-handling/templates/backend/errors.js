// Spec §3 + §4.1 — every thrown error extends AppError. Codes come ONLY from the catalog in spec §3.
class AppError extends Error {
  constructor(code, httpStatus, message, { details, retryable = false, cause } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.retryable = retryable;
    this.cause = cause; // original error, for logs only — never sent to the client
  }
}

class ValidationError extends AppError {
  constructor(details) {
    super('VALIDATION_FAILED', 400, 'Please correct the highlighted fields.', { details });
  }
}
class UnauthenticatedError extends AppError {
  constructor() {
    super('UNAUTHENTICATED', 401, 'Please sign in again.');
  }
}
class ForbiddenError extends AppError {
  constructor() {
    super('FORBIDDEN', 403, 'You do not have permission to do that.');
  }
}
class NotFoundError extends AppError {
  constructor(what = 'Record') {
    super('NOT_FOUND', 404, `${what} not found.`);
  }
}
class ConflictError extends AppError {
  constructor(message = 'This record was changed by someone else. Reload to see the latest.', opts) {
    super('CONFLICT', 409, message, opts);
  }
}
class BusinessRuleError extends AppError {
  constructor(message, opts) {
    super('BUSINESS_RULE_VIOLATION', 422, message, opts);
  }
}
class RateLimitedError extends AppError {
  constructor(retryAfterSeconds, opts = {}) {
    super('RATE_LIMITED', 429, 'Too many requests. Please wait a moment and try again.', { ...opts, retryable: true });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
class UpstreamTimeoutError extends AppError {
  constructor(opts = {}) {
    super('UPSTREAM_TIMEOUT', 504, 'This is taking longer than expected. Please try again.', { ...opts, retryable: true });
  }
}
class UpstreamUnavailableError extends AppError {
  constructor(opts = {}) {
    super('UPSTREAM_UNAVAILABLE', 503, 'A service we depend on is unavailable. Please try again shortly.', { ...opts, retryable: true });
  }
}
class DatabaseUnavailableError extends AppError {
  constructor(opts = {}) {
    super('DATABASE_UNAVAILABLE', 503, 'We cannot reach our database right now. Please try again shortly.', { ...opts, retryable: true });
  }
}
class InternalError extends AppError {
  constructor(opts = {}) {
    super('INTERNAL_ERROR', 500, 'Something went wrong. Please try again or contact support.', opts);
  }
}

module.exports = {
  AppError,
  ValidationError,
  UnauthenticatedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  BusinessRuleError,
  RateLimitedError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
  DatabaseUnavailableError,
  InternalError,
};
