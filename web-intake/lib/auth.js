// Who may open the owner-only pages and jobs (/api/mail/..., manual runs): whoever knows CRON_CHECK_SECRET
// (the schedule on cron-job.org uses it) or the dashboard token (the Mail tools buttons on the dashboard use it).
// It is sent either as "Authorization: Bearer ..." or as ?secret=... in the address.
const crypto = require('crypto');

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isCronAuthorized(req) {
  const allowed = [process.env.CRON_CHECK_SECRET, process.env.DASHBOARD_ACCESS_TOKEN].filter(Boolean);
  if (!allowed.length) return false;                              // never let "undefined" match "undefined"
  const bearer = String((req.headers && req.headers.authorization) || '');
  const given = [
    bearer.startsWith('Bearer ') ? bearer.slice(7) : '',
    req.query && typeof req.query.secret === 'string' ? req.query.secret : ''
  ].filter(Boolean);
  return given.some(g => allowed.some(a => same(g, a)));
}

module.exports = { isCronAuthorized };