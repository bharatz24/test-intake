// Spec §4.3 + §4.4 — the ONLY place that sends error responses. Register it last.
const { AppError } = require('./errors');

const SAFE_INTERNAL_MESSAGE = 'Something went wrong. Please try again or contact support.';

function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return next(err); // mid-stream: let Express close the connection

    const known = err instanceof AppError;
    const status = known ? err.httpStatus : 500;
    const code = known ? err.code : 'INTERNAL_ERROR';

    logger[status >= 500 ? 'error' : 'warn']({
      requestId: req.id,
      code,
      status,
      path: req.path,
      userId: req.user?.id,
      err: { message: err.message, stack: err.stack, cause: err.cause?.message },
    });

    if (known && err.retryAfterSeconds) res.set('Retry-After', String(err.retryAfterSeconds));

    res.status(status).json({
      error: {
        code,
        message: known ? err.message : SAFE_INTERNAL_MESSAGE,
        details: known ? err.details : undefined,
        requestId: req.id,
        retryable: known ? err.retryable : false,
      },
    });
  };
}

// Express 4: wrap async handlers so rejections reach errorHandler. (Express 5 does this natively.)
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Never keep running in an unknown state — log and exit; the process manager restarts us.
function installProcessHandlers(logger) {
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'unhandledRejection');
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaughtException');
    process.exit(1);
  });
}

module.exports = { errorHandler, asyncHandler, installProcessHandlers };
