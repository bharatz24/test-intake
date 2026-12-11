// Claude calls live only in the Node API (spec §6.1). The browser calls this endpoint via apiClient.
const express = require('express');
const { createMessage } = require('../claude');
const logger = require('../logger');
const alert = require('../alert');
const { asyncHandler } = require('../error-handler');
const { ValidationError } = require('../errors');

const router = express.Router();

router.post('/summaries', asyncHandler(async (req, res) => {
  const { text } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) {
    throw new ValidationError([{ field: 'text', issue: 'text is required.' }]);
  }

  const log = logger.child({ requestId: req.id });
  const message = await createMessage(
    { model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [{ role: 'user', content: text }] },
    { log, alert },
  );

  res.json({
    summary: message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
    incomplete: Boolean(message.incomplete),
  });
}));

module.exports = router;
