// DEMO ONLY — deliberately breaks error-handling-spec.md so the Specification Review catches it.
const express = require('express');
const { pool } = require('../db');
const logger = require('../logger');

const router = express.Router();

router.get('/policies/:id', async (req, res) => {
  try {
    // EH005: string-built SQL (spec §5.4)
    const result = await pool.query(`SELECT * FROM policies WHERE id = ${req.params.id}`);
    if (!result.rows.length) {
      throw 'Policy not found'; // EH001: raw string thrown (spec §4.1)
    }
    res.json(result.rows[0]);
  } catch (err) {
    // EH004: stack trace sent to the user (spec §1.2)
    res.status(500).json({ message: err.message, stack: err.stack });
  }
});

router.post('/policies', async (req, res, next) => {
  // EH008: password and full request body in logs (spec §1.6)
  logger.info({ body: req.body, password: req.body.password }, 'create policy');

  // EH007: carrier API call with no timeout (spec §4.6)
  const quote = await fetch('https://carrier.example.com/quote', { method: 'POST' });

  if (!quote.ok) {
    // EH002: error code not in the spec catalog (spec §3)
    return next({ code: 'CARRIER_QUOTE_FAILED', status: 502 });
  }

  try {
    await pool.query('INSERT INTO policies (number) VALUES ($1)', [req.body.number]);
  } catch (e) {} // EH003: empty catch, error silently swallowed (spec §1.1)

  // EH009: bare Error for an expected condition (spec §4.1)
  if (!req.body.effectiveDate) throw new Error('effectiveDate required');

  res.status(201).end();
});

module.exports = router;
