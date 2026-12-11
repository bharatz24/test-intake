// Demo API routes — follows error-handling-spec.md (AppError subclasses, parameterized SQL,
// next(err) to the central error handler, timeouts on outbound calls, no secrets in logs).
const express = require('express');
const { query, mapPgError } = require('../db');
const logger = require('../logger');
const { asyncHandler } = require('../error-handler');
const {
  NotFoundError,
  ValidationError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} = require('../errors');

const router = express.Router();
const CARRIER_TIMEOUT_MS = 30_000; // third-party call (spec §4.6)

router.get('/policies/:id', asyncHandler(async (req, res) => {
  const result = await query('SELECT * FROM policies WHERE id = $1', [req.params.id]);
  if (!result.rows.length) {
    throw new NotFoundError('Policy');
  }
  res.json(result.rows[0]);
}));

router.post('/policies', asyncHandler(async (req, res) => {
  // Log IDs and field names only — never the body or credentials (spec §1.6).
  const fields = Object.keys(req.body || {});
  logger.info({ requestId: req.id, fields }, 'create policy');

  if (!req.body.effectiveDate) {
    throw new ValidationError([{ field: 'effectiveDate', issue: 'effectiveDate is required.' }]);
  }

  let quote;
  try {
    quote = await fetch('https://carrier.example.com/quote', {
      method: 'POST',
      signal: AbortSignal.timeout(CARRIER_TIMEOUT_MS),
    });
  } catch (err) {
    throw err.name === 'TimeoutError'
      ? new UpstreamTimeoutError({ cause: err })
      : new UpstreamUnavailableError({ cause: err });
  }

  if (!quote.ok) {
    throw new UpstreamUnavailableError({ details: [{ field: 'carrier', issue: `Quote request failed (${quote.status}).` }] });
  }

  try {
    await query('INSERT INTO policies (number) VALUES ($1)', [req.body.number]);
  } catch (err) {
    logger.error({ requestId: req.id, code: err.code, constraint: err.constraint }, 'insert policy failed');
    throw mapPgError(err);
  }

  res.status(201).end();
}));

module.exports = router;
