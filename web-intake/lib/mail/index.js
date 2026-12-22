// The ONE door to email for the rest of the system. MAIL_PROVIDER picks the driver:
//   gmail (the default) = lib/gmail.js, exactly as before     graph = Microsoft Outlook / Microsoft 365 (lib/mail/graph.js)
// The Outlook driver is only loaded when it is chosen, so a problem in it can never affect a Gmail setup.
const gmail = require('../gmail');
const { MailAuthError } = require('./oauth');

const provider = () => (String(process.env.MAIL_PROVIDER || 'gmail').trim().toLowerCase() === 'graph' ? 'graph' : 'gmail');

// When Outlook says "sign in again", tell the owner (once a day) how to reconnect.
async function tellOwnerToReconnect(e) {
  try {
    const { alertOwner } = require('../notify');
    const app = String(process.env.APP_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    await alertOwner({
      level: 'warn', key: 'mail_reconnect', dedupeHours: 24,
      headline: 'The Outlook mailbox needs to be reconnected',
      lines: [
        `Microsoft said: ${String(e.message).slice(0, 200)}`,
        'Until it is reconnected, emails cannot be sent or read through Outlook. Nothing is lost: leads and requests are still saved.',
        `To reconnect, open this address and sign in again: https://${app}/api/mail/connect?secret=`,
        'and type the value of CRON_CHECK_SECRET straight after the = sign. You find it in Vercel: Settings, Environment Variables.'
      ]
    });
  } catch (err) { console.error('could not send the reconnect alert:', err.message); }
}

async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof MailAuthError && provider() === 'graph') await tellOwnerToReconnect(e);
    throw e;
  }
}

// Same call as the Gmail one: sendEmail({ to, subject, body, cc }).
// A visitor can type anything in an email box. Only one normal address becomes the "Reply to".
const replyAddress = v => (/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[A-Za-z]{2,}$/.test(String(v || '').trim()) ? String(v).trim() : undefined);

// Same call as the Gmail one, plus replyTo: pressing "Reply" then goes to the customer.
function sendEmail({ to, subject, body, cc, replyTo }) {
  const reply = replyAddress(replyTo);
  return guarded(async () => {
    if (provider() === 'gmail') return gmail.sendEmail({ to, subject, body, cc, replyTo: reply });
    await require('./graph').sendMail({ to, cc, subject, text: body, replyTo: reply });
  });
}

// For alerts to the owner only. If Outlook itself is the problem, the alert goes through Gmail when Gmail is set up.
async function sendAlertEmail({ to, subject, body }) {
  try {
    if (provider() === 'gmail') return await gmail.sendEmail({ to, subject, body });
    await require('./graph').sendMail({ to, subject, text: body });
  } catch (e) {
    const canFallBack = provider() === 'graph' && process.env.GMAIL_ADDRESS && process.env.GMAIL_APP_PASSWORD;
    if (!canFallBack) throw e;
    console.warn('alert: Outlook failed, sending the alert through Gmail instead:', e.message);
    return gmail.sendEmail({ to, subject, body });
  }
}

let cached = { at: 0, address: '' };
async function mailboxAddress() {
  if (provider() === 'gmail') return String(process.env.GMAIL_ADDRESS || '').trim().toLowerCase();
  if (cached.address && Date.now() - cached.at < 5 * 60 * 1000) return cached.address;
  try { cached = { at: Date.now(), address: String(await require('./graph').mailboxAddress()).toLowerCase() }; }
  catch { return ''; }
  return cached.address;
}

// Reads unread mail and hands each one to handler(email), where email = { id, fullName, email, subject, snippet }.
// handler returns:  true -> handled, mark it read     'skip' -> ignore it, but mark it read     false -> leave it unread, retry next run
async function processUnreadGraph(handler, { sinceDays = 1, maxMessages = 5, budgetMs = 20000 } = {}) {
  const graph = require('./graph');
  const { withJob } = require('../lock');
  const deadline = Date.now() + budgetMs;
  const result = { checked: 0, processed: 0, ranOutOfTime: false, timings: {}, perEmail: [] };

  const ran = await withJob('check_email', 90, async () => {
    const own = (await mailboxAddress()).toLowerCase();
    const t0 = Date.now();
    const messages = await graph.fetchUnread({ sinceDays, max: maxMessages });
    result.timings.fetchMs = Date.now() - t0;

    for (const m of messages) {
      if (Date.now() > deadline) { result.ranOutOfTime = true; break; }
      result.checked++;
      const addr = m.from.address;
      const email = {
        id: m.graphMessageId, fullName: m.from.name || '', email: addr, subject: m.subject, snippet: m.text.slice(0, 500),
        bulk: Boolean(m.headers.listUnsubscribe) || /bulk|junk|list/i.test(m.headers.precedence)    // newsletters and marketing mail
      };

      // Never leads: our own mail, delivery-failure notices, and automatic replies (out of office and the like).
      const auto = (m.headers.autoSubmitted && !/^no$/i.test(m.headers.autoSubmitted)) || /bulk|junk|list/i.test(m.headers.precedence) || Boolean(m.headers.xAutoreply);
      const noise = (own && addr === own) || /^(mailer-daemon|postmaster)@/i.test(addr) || auto;

      const outcome = noise ? 'skip' : await Promise.resolve().then(() => handler(email)).catch(err => {
        console.error(`check-email: handler threw for ${addr} -- leaving unread:`, err.message);
        return false;
      });
      if (!outcome) { result.perEmail.push({ from: addr, left: 'unread' }); continue; }

      try {
        await graph.markSeen([m.graphMessageId]);
        if (outcome !== 'skip') result.processed++;
        result.perEmail.push({ from: addr, markedRead: true, ...(outcome === 'skip' ? { skipped: true } : {}) });
      } catch (err) {
        console.error(`check-email: could not mark ${addr}'s email as read (it will come back next run):`, err.message);
        result.perEmail.push({ from: addr, markedRead: false });
      }
    }
    return result;
  });

  if (ran && ran.skipped && !('checked' in ran)) return { ...result, skipped: 'another run was still in progress' };
  return result;
}

function processUnreadEmails(handler, opts) {
  if (provider() === 'gmail') return gmail.processUnreadEmails(handler, opts);
  return guarded(() => processUnreadGraph(handler, opts));
}

// For the dashboard: is the mailbox working?
async function mailStatus() {
  if (provider() === 'gmail') return { provider: 'gmail', status: 'connected', address: process.env.GMAIL_ADDRESS || null };
  try {
    const { supabase } = require('../db');
    const { data, error } = await supabase.from('mail_accounts').select('address, status, last_error').eq('provider', 'graph').limit(1);
    if (error) throw new Error(error.message);        // a database problem is not the same as "not connected"
    const row = data && data[0];
    return { provider: 'graph', status: row ? row.status : 'not_connected', address: row ? row.address : null, lastError: row ? row.last_error : null };
  } catch (e) {
    console.error('mailStatus failed:', e.message);
    return null;
  }
}

module.exports = { provider, sendEmail, sendAlertEmail, processUnreadEmails, mailboxAddress, mailStatus, MailAuthError };