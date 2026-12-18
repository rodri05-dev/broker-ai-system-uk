const crypto = require('crypto');
const { withSentry } = require('../../lib/sentry');
const { createClient } = require('@supabase/supabase-js');
const { sendEmail } = require('../../lib/mail');
const { draftLink, classWords, ukDate, pounds } = require('../../lib/coi');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// Everything on this page can come from a visitor's chat, so every value is escaped before it is shown.
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
// Only a normal web address may become a link.
const safeUrl = u => (/^https:\/\//i.test(String(u || '')) ? esc(u) : '#');
const ukTime = v => new Date(v).toLocaleString('en-GB', { timeZone: 'Europe/London' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- The password: the same one as the dashboard (DASHBOARD_ACCESS_TOKEN) -------------------------
// After a correct password the browser gets a sign-in cookie for 8 hours. Nothing is stored on our side.
const secret = () => String(process.env.DASHBOARD_ACCESS_TOKEN || '');
const hash = v => crypto.createHash('sha256').update(String(v)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));
const sign = exp => crypto.createHmac('sha256', secret()).update(`coi:${exp}`).digest('hex');
const newCookie = () => {
  const exp = Date.now() + 8 * 3600 * 1000;
  return `coi_auth=${exp}.${sign(exp)}; Path=/api/coi; Max-Age=28800; HttpOnly; Secure; SameSite=Lax`;
};
function loggedIn(req) {
  if (!secret()) return false;
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)coi_auth=(\d+)\.([0-9a-f]+)/);
  return Boolean(m) && Number(m[1]) > Date.now() && same(m[2], sign(m[1]));
}

// The link to the insurer's own document: a normal https address, no spaces, not absurdly long.
function cleanDocumentUrl(v) {
  const s = String(v || '').trim();
  if (!s || s.length > 500 || /\s/.test(s)) return null;
  try { return new URL(s).protocol === 'https:' ? s : null; } catch { return null; }
}

// True when the link points at OUR OWN system (a draft worksheet, or this app). Those must never be sent.
function isOurOwn(u) {
  try {
    const url = new URL(u);
    const app = String(process.env.APP_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '').toLowerCase();
    if (app && url.hostname.toLowerCase() === app) return true;
    return /coi-drafts|private-drafts/.test(decodeURIComponent(url.pathname).toLowerCase());
  } catch { return true; }
}

// Did the person who asked use the email we have on file for this client?
function whoAsked(coi) {
  const asked = String(coi.requested_by_email || '').trim().toLowerCase();
  const onFile = String(coi.contacts?.email || '').trim().toLowerCase();
  if (!asked) return { text: 'We do not know who asked: no email was saved with this request. Check with the client before you approve.', warn: true };
  if (!onFile) return { text: `Asked by ${asked}. There is no email on file for this client, so this cannot be checked. Check with the client before you approve.`, warn: true };
  if (asked !== onFile) return { text: `The person who asked used ${asked}, but the client record has ${onFile}. Call the client on a number you already have before you approve.`, warn: true };
  return { text: `Asked by ${asked} (matches the client record).`, warn: false };
}

const page = (body) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<style>body{font:16px/1.5 Georgia,serif;color:#152238;background:#f6f4ef;margin:0;padding:48px 20px}
.w{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2ddd0;border-radius:8px;padding:32px}
h2{margin:0 0 6px;font-size:1.3rem}dl{font-family:Arial,sans-serif;font-size:.9rem}
dt{color:#6b7688;font-size:.72rem;text-transform:uppercase;margin-top:14px}dd{margin:2px 0 0}
a.pdf{display:inline-block;margin:6px 0 0;font-family:Arial,sans-serif;font-size:.9rem}
label{display:block;font:600 .85rem Arial,sans-serif;margin:18px 0 4px}
input[type=text],input[type=url],input[type=password]{width:100%;padding:11px 12px;font:1rem Arial,sans-serif;border:1px solid #d8d2c4;border-radius:3px}
.hint{font:.78rem Arial,sans-serif;color:#6b7688;margin:4px 0 0}
.err{background:#fbe4e4;color:#a02c2c;font:.9rem Arial,sans-serif;padding:10px 12px;border-radius:3px;margin:14px 0}
.warn{background:#fbeecd;color:#7a5216;font:.9rem Arial,sans-serif;padding:10px 12px;border-radius:3px;margin:14px 0}
.okbox{background:#e1efe4;color:#2f5a38;font:.9rem Arial,sans-serif;padding:10px 12px;border-radius:3px;margin:14px 0}
button{width:100%;padding:14px;background:#152238;color:#fff;border:none;border-radius:3px;
font:600 15px Arial,sans-serif;cursor:pointer;margin-top:18px}
button.second{background:#fff;color:#152238;border:1px solid #d8d2c4;margin-top:10px}
small{display:block;color:#6b7688;font-family:Arial,sans-serif;font-size:.78rem;margin-top:14px}</style>
<div class="w">${body}</div>`;

const loginPage = (id, error = '') => page(`
      <h2>Sign in to review</h2>
      <p style="font-family:Arial,sans-serif;font-size:.9rem;color:#6b7688">Type the broker dashboard password. Nothing is shown or sent until you do.</p>
      ${error ? `<div class="err">${esc(error)}</div>` : ''}
      <form method="POST" action="/api/coi/approve">
        <input type="hidden" name="action" value="login">
        <input type="hidden" name="id" value="${esc(id)}">
        <label for="pw">Password</label>
        <input id="pw" type="password" name="password" autocomplete="current-password" required autofocus>
        <button type="submit">Continue</button>
      </form>`);

function reviewPage(coi, id, { error = '', name = '', docUrl = '', policy = null, draftUrl = null } = {}) {
  const who = whoAsked(coi);
  const expired = policy && policy.expiration_date && new Date(policy.expiration_date) < new Date();
  const policyBlock = policy ? `
        <dt>Insurer</dt><dd>${esc(policy.carrier_name || '—')}</dd>
        <dt>Policy number</dt><dd>${esc(policy.policy_number || '—')}</dd>
        <dt>Class of insurance</dt><dd>${esc(classWords(policy.line_of_business))}</dd>
        <dt>Start date / renewal date</dt><dd>${esc(ukDate(policy.effective_date))} to ${esc(ukDate(policy.expiration_date))}</dd>
        <dt>Limit of indemnity (any one occurrence)</dt><dd>${esc(pounds(policy.each_occurrence_limit))}</dd>
        <dt>Aggregate limit (if any)</dt><dd>${esc(pounds(policy.general_aggregate_limit))}</dd>` : '';
  return page(`
      <h2>Review this evidence of insurance</h2>
      <p style="font-family:Arial,sans-serif;font-size:.9rem;color:#6b7688">Nothing has been sent yet. Check every field against the policy before approving.</p>
      <div class="${who.warn ? 'warn' : 'okbox'}">${esc(who.text)}</div>
      ${policy ? '' : '<div class="err">No policy is linked to this request. Do not approve until you have checked the cover.</div>'}
      ${expired ? '<div class="err">This policy has expired. Do not approve until you have checked the cover.</div>' : ''}
      <dl>
        <dt>Insured</dt><dd>${esc(coi.contacts?.company_name || coi.contacts?.full_name || '—')}</dd>
        <dt>Certificate holder</dt><dd>${esc(coi.certificate_holder_name || '—')}</dd>
        <dt>Holder address</dt><dd>${esc(coi.certificate_holder_address || '—')}</dd>
        <dt>Will be emailed to</dt><dd>${esc(coi.certificate_holder_email || 'no address captured — it will come back to you instead')}</dd>
        <dt>Project</dt><dd>${esc(coi.project_description || '—')}</dd>${policyBlock}
      </dl>
      ${draftUrl ? `<a class="pdf" href="${safeUrl(draftUrl)}" target="_blank" rel="noopener">Open the draft worksheet (internal, never sent, link works for 10 minutes) →</a>` : '<div class="hint">The draft worksheet is not available for this request.</div>'}
      ${error ? `<div class="err">${esc(error)}</div>` : ''}
      <form method="POST" action="/api/coi/approve">
        <input type="hidden" name="id" value="${esc(id)}">
        <label for="docUrl">Link to the insurer's own document</label>
        <input id="docUrl" type="url" name="documentUrl" value="${esc(docUrl)}" placeholder="https://...">
        <div class="hint">Paste the link to the real document issued by the insurer (from the insurer's portal or your own system). The holder receives this link. The draft worksheet is never sent.</div>
        <label for="who">Your name</label>
        <input id="who" type="text" name="producerName" value="${esc(name)}" maxlength="80">
        <button type="submit" name="action" value="approve">Approve and send</button>
        <button type="submit" name="action" value="reject" class="second">Do not send (reject)</button>
      </form>
      <small>By approving you confirm, as an authorised member of the broker's team, that the cover shown is in force and accurate.</small>`);
}

async function loadReview(coi) {
  const policyReq = coi.policy_id
    ? supabase.from('policies').select('*').eq('id', coi.policy_id).maybeSingle().then(r => r.data || null)
    : Promise.resolve(null);
  const [policy, draftUrl] = await Promise.all([policyReq, draftLink(coi.id)]);
  return { policy, draftUrl };
}

module.exports = async (req, res) => {
  const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
  const id = String((req.query && req.query.id) || body.id || '');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  // No password set in Vercel = nothing can be approved. It never falls back to "open".
  if (!secret()) return res.status(503).send(page('<h2>Approval is switched off.</h2><p>The dashboard password (DASHBOARD_ACCESS_TOKEN) is not set in Vercel.</p>'));
  if (!UUID.test(id)) return res.status(400).send(page('<h2>Missing or wrong request id.</h2>'));

  // --- Sign in ---------------------------------------------------------------
  if (req.method === 'POST' && body.action === 'login') {
    if (same(body.password || '', secret())) {
      res.setHeader('Set-Cookie', newCookie());
      res.setHeader('Location', `/api/coi/approve?id=${id}`);
      return res.status(303).send('');
    }
    await sleep(1000);   // slows down anyone guessing
    return res.status(401).send(loginPage(id, 'Wrong password.'));
  }
  if (!loggedIn(req)) return res.status(req.method === 'POST' ? 401 : 200).send(loginPage(id));

  const { data: coi } = await supabase.from('coi_requests')
    .select('*, contacts(company_name, full_name, email)').eq('id', id).maybeSingle();
  if (!coi) return res.status(404).send(page('<h2>Not found.</h2>'));

  const alreadySent = () => page(`<h2>Already sent.</h2><p>This request went out on ${esc(ukTime(coi.approved_at))} (UK time).</p>`);

  // --- GET: show it for review, send nothing ---------------------------------
  if (req.method !== 'POST') {
    if (coi.status === 'sent') return res.status(200).send(alreadySent());
    if (coi.status === 'rejected') return res.status(200).send(page('<h2>Rejected.</h2><p>This request was rejected. Nothing was sent.</p>'));
    return res.status(200).send(reviewPage(coi, id, await loadReview(coi)));
  }

  // --- POST: approve or reject -----------------------------------------------
  if (coi.status === 'sent') return res.status(200).send(alreadySent());

  const producerName = String(body.producerName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const again = async extra => reviewPage(coi, id, { ...(await loadReview(coi)), name: producerName, docUrl: body.documentUrl, ...extra });
  if (producerName.length < 2) return res.status(400).send(await again({ error: 'Please type your name.' }));

  if (body.action === 'reject') {
    const { data: rejected, error: rejectError } = await supabase.from('coi_requests')
      .update({ status: 'rejected' }).eq('id', id).eq('status', 'pending_review').select('id');
    if (rejectError) { console.error('reject failed:', rejectError.message); return res.status(500).send(page('<h2>Something went wrong.</h2><p>Nothing was changed. Please try again.</p>')); }
    if (!rejected || !rejected.length) return res.status(200).send(page(`<h2>Not waiting for approval.</h2><p>This request is marked "${esc(coi.status)}", so nothing was changed.</p>`));
    await supabase.from('producer_activity').insert({ activity_type: 'coi_rejected', contact_id: coi.contact_id, details: { coi_request_id: id, rejected_by: producerName } });
    return res.status(200).send(page('<h2>Not sent.</h2><p>The request is marked as rejected. Nothing was emailed.</p>'));
  }

  const docUrl = cleanDocumentUrl(body.documentUrl);
  if (!docUrl) return res.status(400).send(await again({ error: "Please paste a valid link (starting with https://) to the insurer's own document." }));
  if (isOurOwn(docUrl)) return res.status(400).send(await again({ error: "That link is the draft worksheet or a page of this system. It can never be sent. Paste the link to the insurer's own document." }));

  // Claim it in ONE step, so a double click or a second tab can never send it twice.
  const { data: claimed, error: claimError } = await supabase.from('coi_requests')
    .update({ status: 'producer_approved', approved_by: producerName, approved_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'pending_review').select('id');
  if (claimError) { console.error('approve: could not claim the request:', claimError.message); return res.status(500).send(page('<h2>Something went wrong.</h2><p>Nothing was sent. Please try again.</p>')); }
  if (!claimed || !claimed.length) {
    // Someone else got there first. Look again, so the message is true right now.
    const { data: now } = await supabase.from('coi_requests').select('status, approved_at').eq('id', id).maybeSingle();
    const st = (now && now.status) || coi.status;
    if (st === 'sent') return res.status(200).send(page(`<h2>Already sent.</h2><p>This request went out on ${esc(ukTime(now.approved_at))} (UK time).</p>`));
    return res.status(200).send(page(st === 'producer_approved'
      ? '<h2>Already being sent.</h2><p>Someone has just approved this one. Nothing more is needed.</p>'
      : `<h2>Not waiting for approval.</h2><p>This request is marked "${esc(st)}", so nothing was sent.</p>`));
  }

  const company = coi.contacts?.company_name || '';
  try {
    if (coi.certificate_holder_email) {
      await sendEmail({
        to: coi.certificate_holder_email,
        cc: process.env.PRODUCER_EMAIL,
        subject: `Evidence of insurance — ${company}`,
        body: `Please find the requested evidence of insurance at the link below.\n\n${docUrl}\n\nIf anything needs correcting, reply to this email.`
      });
    } else {
      await sendEmail({
        to: process.env.PRODUCER_EMAIL,
        subject: `Evidence of insurance approved, no recipient on file — send manually: ${company}`,
        body: `Approved by ${producerName}, but no certificate holder email was captured during intake. Please send the insurer's document to the holder yourself.\n\nHolder: ${coi.certificate_holder_name || '—'}\nAddress: ${coi.certificate_holder_address || '—'}\nDocument: ${docUrl}`
      });
    }
  } catch (e) {
    console.error('approve: sending failed:', e.message);
    // Nothing went out: put it back so it can be approved again.
    await supabase.from('coi_requests').update({ status: 'pending_review', approved_by: null, approved_at: null }).eq('id', id);
    return res.status(500).send(page('<h2>The email could not be sent.</h2><p>Nothing was sent and the request is still waiting. Please try again in a minute.</p>'));
  }

  const done = await supabase.from('coi_requests').update({ status: 'sent' }).eq('id', id);
  if (done.error) console.error('approve: sent, but could not mark it sent:', done.error.message);
  // Keep the link we sent. If the column is missing this only logs; it never undoes the send.
  const kept = await supabase.from('coi_requests').update({ issued_document_url: docUrl }).eq('id', id);
  if (kept.error) console.warn('approve: could not save the document link (run the SQL for issued_document_url):', kept.error.message);

  await supabase.from('producer_activity').insert({
    activity_type: 'coi_generated', contact_id: coi.contact_id,
    details: { coi_request_id: id, approved_by: producerName, document_url: docUrl }
  });

  res.status(200).send(page('<h2>Sent.</h2><p>The insurer\'s document link has gone out and the record is updated.</p>'));
};
module.exports = withSentry(module.exports);