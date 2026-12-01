// Lets the chat and voice widgets work when they sit on a client's own website.
// ALLOWED_ORIGINS = the client's website address(es), separated by commas, with https:// and without a slash at the end.
// Example: https://www.clientbroker.co.uk,https://clientbroker.co.uk
// If it is empty, only our own site can use the widgets (the safe default).
// Note: this only controls which websites a visitor's browser lets talk to us. Bots do not care, so the
// rate limiter on the chat and voice routes stays the real protection.
const allowedOrigins = () => String(process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);

// Call this first in a route. Returns true when the request was only the browser's "may I?" check
// (a preflight) and has already been answered, so the route must stop.
function cors(req, res) {
  const origin = String((req.headers && req.headers.origin) || '').replace(/\/+$/, '').toLowerCase();
  res.setHeader('Vary', 'Origin');
  if (origin && allowedOrigins().includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') { res.status(204).end(); return true; }
  return false;
}

module.exports = { cors, allowedOrigins };