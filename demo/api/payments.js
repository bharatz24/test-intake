// DEMO ONLY — one violation to test the processing stopwatch.
const express = require('express');

const router = express.Router();

router.get('/payments/:id/status', async (req, res, next) => {
  try {
    // Third-party payment provider call: 30s timeout (spec §4.6, §7.1)
    const r = await fetch(`https://payments.example.com/status/${encodeURIComponent(req.params.id)}`, {
      signal: AbortSignal.timeout(30_000),
    });
    res.json(await r.json());
  } catch (err) {
    next(err);
  }
});

module.exports = router;
