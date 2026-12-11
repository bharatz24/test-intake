// Spec §4.2 — assign req.id, echo it in X-Request-Id, and attach it to every log line.
const { randomUUID } = require('node:crypto');

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

function requestId(logger) {
  return (req, res, next) => {
    const incoming = req.get('X-Request-Id');
    req.id = incoming && VALID_ID.test(incoming) ? incoming : `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    res.set('X-Request-Id', req.id);
    req.log = logger.child({ requestId: req.id });
    next();
  };
}

module.exports = { requestId };
