const { withSentry } = require('../../lib/sentry');
const { createClient } = require('@supabase/supabase-js');
const { sendEmail } = require('../../lib/mail');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// Everything on this page can come from a visitor's chat, so every value is escaped before it is shown.
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
// Only a normal web address may become a link.
const safeUrl = u => (/^https:\/\//i.test(String(u || '')) ? esc(u) : '#');
const ukTime = v => new Date(v).toLocaleString('en-GB', { timeZone: 'Europe/London' });

// The link to the insurer's own document: a normal https address, no spaces, not absurdly long.
function cleanDocumentUrl(v) {
  const s = String(v || '').trim();
  if (!s || s.length > 500 || /\s/.test(s)) return null;
  try { return new URL(s).protocol === 'https:' ? s : null; } catch { return null; }
}

const page = (body) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px/1.5 Georgia,serif;color:#152238;background:#f6f4ef;margin:0;padding:48px 20px}
.w{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2ddd0;border-radius:8px;padding:32px}
h2{margin:0 0 6px;font-size:1.3rem}dl{font-family:Arial,sans-serif;font-size:.9rem}
dt{color:#6b7688;font-size:.72rem;text-transform:uppercase;margin-top:14px}dd{margin:2px 0 0}
a.pdf{display:inline-block;margin:6px 0 0;font-family:Arial,sans-serif;font-size:.9rem}
label{display:block;font:600 .85rem Arial,sans-serif;margin:18px 0 4px}
input[type=text],input[type=url]{width:100%;padding:11px 12px;font:1rem Arial,sans-serif;border:1px solid #d8d2c4;border-radius:3px}
.hint{font:.78rem Arial,sans-serif;color:#6b7688;margin:4px 0 0}
.err{background:#fbe4e4;color:#a02c2c;font:.9rem Arial,sans-serif;padding:10px 12px;border-radius:3px;margin:14px 0}
button{width:100%;padding:14px;background:#152238;color:#fff;border:none;border-radius:3px;
font:600 15px Arial,sans-serif;cursor:pointer;margin-top:18px}
small{display:block;color:#6b7688;font-family:Arial,sans-serif;font-size:.78rem;margin-top:14px}</style>
<div class="w">${body}</div>`;

function reviewPage(coi, id, { error = '', name = '', docUrl = '' } = {}) {
  return page(`
      <h2>Review this certificate</h2>
      <p style="font-family:Arial,sans-serif;font-size:.9rem;color:#6b7688">Nothing has been sent yet. Check every field against the policy before approving.</p>
      <dl>
        <dt>Insured</dt><dd>${esc(coi.contacts?.company_name || coi.contacts?.full_name || '—')}</dd>
        <dt>Certificate holder</dt><dd>${esc(coi.certificate_holder_name || '—')}</dd>
        <dt>Holder address</dt><dd>${esc(coi.certificate_holder_address || '—')}</dd>
        <dt>Will be emailed to</dt><dd>${esc(coi.certificate_holder_email || 'no address captured — it will come back to you instead')}</dd>
        <dt>Project</dt><dd>${esc(coi.project_description || '—')}</dd>
      </dl>
      <a class="pdf" href="${safeUrl(coi.pdf_url)}" target="_blank" rel="noopener">Open the draft worksheet (internal, never sent) →</a>
      ${error ? `<div class="err">${esc(error)}</div>` : ''}
      <form method="POST" action="/api/coi/approve">
        <input type="hidden" name="id" value="${esc(id)}">
        <label for="docUrl">Link to the insurer's own document</label>
        <input id="docUrl" type="url" name="documentUrl" value="${esc(docUrl)}" placeholder="https://..." required>
        <div class="hint">Paste the link to the real document issued by the insurer (from the insurer's portal or your own system). The holder receives this link. The draft worksheet above is never sent.</div>
        <label for="who">Your name</label>
        <input id="who" type="text" name="producerName" value="${esc(name)}" maxlength="80" required>
        <button type="submit">Approve and send</button>
      </form>
      <small>By approving you confirm, as an authorised member of the broker's team, that the cover shown is in force and accurate.</small>`);
}

module.exports = async (req, res) => {
  const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
  const id = (req.query && req.query.id) || body.id;
  res.setHeader('Content-Type', 'text/html');
  if (!id) return res.status(400).send(page('<h2>Missing certificate id.</h2>'));

  const { data: coi } = await supabase.from('coi_requests')
    .select('*, contacts(company_name, full_name)').eq('id', id).maybeSingle();
  if (!coi) return res.status(404).send(page('<h2>Not found.</h2>'));

  const alreadySent = () => page(`<h2>Already sent.</h2><p>This certificate went out on ${esc(ukTime(coi.approved_at))} (UK time).</p>`);

  // --- GET: show it for review, send nothing ---------------------------------
  if (req.method !== 'POST') {
    if (coi.status === 'sent') return res.status(200).send(alreadySent());
    return res.status(200).send(reviewPage(coi, id));
  }

  // --- POST: actually send ---------------------------------------------------
  if (coi.status === 'sent') return res.status(200).send(alreadySent());

  const producerName = String(body.producerName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const docUrl = cleanDocumentUrl(body.documentUrl);
  if (producerName.length < 2) return res.status(400).send(reviewPage(coi, id, { error: 'Please type your name.', name: producerName, docUrl: body.documentUrl }));
  if (!docUrl) return res.status(400).send(reviewPage(coi, id, { error: "Please paste a valid link (starting with https://) to the insurer's own document. The draft worksheet cannot be sent.", name: producerName, docUrl: body.documentUrl }));

  // Claim it in ONE step, so a double click or a second tab can never send it twice.
  const { data: claimed, error: claimError } = await supabase.from('coi_requests')
    .update({ status: 'producer_approved', approved_by: producerName, approved_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'pending_review').select('id');
  if (claimError) { console.error('approve: could not claim the request:', claimError.message); return res.status(500).send(page('<h2>Something went wrong.</h2><p>Nothing was sent. Please try again.</p>')); }
  if (!claimed || !claimed.length) {
    // Someone else got there first. Look again, so the message is true right now.
    const { data: now } = await supabase.from('coi_requests').select('status, approved_at').eq('id', id).maybeSingle();
    const st = (now && now.status) || coi.status;
    if (st === 'sent') return res.status(200).send(page(`<h2>Already sent.</h2><p>This certificate went out on ${esc(ukTime(now.approved_at))} (UK time).</p>`));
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
        subject: `Certificate approved, no recipient on file — send manually: ${company}`,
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
