// DEMO ONLY — new violations to test per-error Resolve in the Spec Review tab.
const express = require('express');
const { pool } = require('../db');
const { NotFoundError } = require('../errors');

const router = express.Router();

router.get('/claims/:id', async (req, res) => {
  // EH005: string-built SQL
  const result = await pool.query('SELECT * FROM claims WHERE id = $1', [req.params.id]);
  if (!result.rows.length) throw new NotFoundError('Claim');
  res.json(result.rows[0]);
});

router.post('/claims/:id/notes', async (req, res) => {
  try {
    await pool.query('INSERT INTO claim_notes (claim_id, note) VALUES ($1, $2)', [req.params.id, req.body.note]);
  } catch (err) {} // EH003: empty catch
  res.status(201).end();
});

module.exports = router;
