// Who may open the owner-only pages and jobs (/api/mail/..., manual runs): whoever knows CRON_CHECK_SECRET,
// sent either as "Authorization: Bearer ..." or as ?secret=... in the address.
const crypto = require('crypto');

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isCronAuthorized(req) {
  const expected = process.env.CRON_CHECK_SECRET;
  if (!expected) return false;                                    // never let "undefined" match "undefined"
  const bearer = String((req.headers && req.headers.authorization) || '');
  const viaHeader = bearer.startsWith('Bearer ') && same(bearer.slice(7), expected);
  const viaQuery = Boolean(req.query) && typeof req.query.secret === 'string' && same(req.query.secret, expected);
  return viaHeader || viaQuery;
}

module.exports = { isCronAuthorized };