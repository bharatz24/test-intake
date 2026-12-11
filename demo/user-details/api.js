// DEMO ONLY — saves the "User details" form. Deliberately breaks error-handling-spec.md
// so the Spec Review tab can show the errors and the orchestration agent can resolve them.
const express = require('express');
const { pool } = require('../db');
const logger = require('../logger');
const { NotFoundError } = require('../errors');

const router = express.Router();

// Save user details
router.post('/users', async (req, res) => {
  // EH008: logs the password and the whole request body
  logger.info({ body: req.body, password: req.body.password }, 'saving user details');

  if (!req.body.email) {
    throw new Error('Email is required'); // EH009: bare Error instead of ValidationError
  }

  try {
    // EH005: SQL built with string concatenation
    await pool.query(
      "INSERT INTO users (first_name, last_name, email) VALUES ('" + req.body.firstName + "', '" + req.body.lastName + "', '" + req.body.email + "')"
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === '23505') {
      // Postgres unique_violation maps to the catalog code CONFLICT (spec §3 / §5)
      return res.status(409).json({ error: { code: 'CONFLICT', message: 'This record already exists.' } });
    }
    // EH004: sends the raw error and stack trace to the user
    res.status(500).json({ message: err.message, stack: err.stack });
  }
});

// Get user details
router.get('/users/:id', async (req, res) => {
  const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
  if (!result.rows.length) {
    throw new NotFoundError('User');
  }
  res.json(result.rows[0]);
});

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
