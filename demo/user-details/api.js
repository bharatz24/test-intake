// DEMO — saves the "User details" form. Follows error-handling-spec.md (AppError subclasses,
// parameterized SQL, next(err) to the central error handler, no secrets in logs, Claude only from the API).
const express = require('express');
const { pool, mapPgError } = require('../db');
const logger = require('../logger');
const alert = require('../alert');
const { createMessage } = require('../claude');
const { asyncHandler } = require('../error-handler');
const { NotFoundError, ValidationError } = require('../errors');

const router = express.Router();

// Save user details
router.post('/users', asyncHandler(async (req, res) => {
  // Log IDs and field names only — never the body or credentials (spec §1.6).
  const fields = Object.keys(req.body || {});
  logger.info({ requestId: req.id, fields }, 'saving user details');

  if (!req.body.email) {
    throw new ValidationError([{ field: 'email', issue: 'Email is required.' }]);
  }

  try {
    await pool.query(
      'INSERT INTO users (first_name, last_name, email) VALUES ($1, $2, $3)',
      [req.body.firstName, req.body.lastName, req.body.email],
    );
  } catch (err) {
    logger.error({ requestId: req.id, code: err.code, constraint: err.constraint }, 'insert user details failed');
    // mapPgError turns 23505 unique_violation into CONFLICT 409 (spec §5); the central handler responds.
    throw mapPgError(err);
  }
  res.status(201).json({ ok: true });
}));

// Suggest a short bio — Claude is called only from the Node API (spec §6.1).
router.post('/users/bio', asyncHandler(async (req, res) => {
  const { firstName } = req.body || {};
  if (typeof firstName !== 'string' || !firstName.trim()) {
    throw new ValidationError([{ field: 'firstName', issue: 'firstName is required.' }]);
  }

  const log = logger.child({ requestId: req.id });
  const message = await createMessage(
    {
      model: 'claude-sonnet-5-5',
      max_tokens: 200,
      messages: [{ role: 'user', content: `Write a one-line bio for ${firstName}` }],
    },
    { log, alert },
  );

  res.json({
    bio: message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
    incomplete: Boolean(message.incomplete),
  });
}));

// Get user details
router.get('/users/:id', asyncHandler(async (req, res) => {
  const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
  if (!result.rows.length) {
    throw new NotFoundError('User');
  }
  res.json(result.rows[0]);
}));

// Delete user details
router.delete('/users/:id', async (req, res, next) => {
  try {
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
  } catch (err) {
    logger.error({ requestId: req.id, err }, 'failed to delete user details');
    return next(err);
  }
  res.status(204).end();
});

module.exports = router;
