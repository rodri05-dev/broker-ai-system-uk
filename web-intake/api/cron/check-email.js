const { withSentry, withCheckIn } = require('../../lib/sentry');
const { processUnreadEmails, mailboxAddress, provider } = require('../../lib/mail');
const { createLead } = require('../../lib/create-lead');
const { isCronAuthorized } = require('../../lib/auth');

module.exports = async (req, res) => {
  if (!isCronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });

  // MAIL_READ_INBOX=off: Outlook is used for SENDING only. The inbox is never read, so a mailbox shared with
  // another system (for example during tests) cannot have its mail taken. Gmail reading is not affected.
  if (provider() === 'graph' && /^(off|0|false|no)$/i.test(String(process.env.MAIL_READ_INBOX || '').trim())) {
    return res.status(200).json({ mailProvider: 'graph', checked: 0, processed: 0, note: 'Reading the Outlook inbox is switched off (MAIL_READ_INBOX=off). Nothing was read.' });
  }

  const ownAddress = (await mailboxAddress()).toLowerCase();
  // LEAD_IGNORE_SENDERS = addresses or domains that are never leads, separated by commas (for example: hubspot.com,news@shop.co.uk)
  const ignored = String(process.env.LEAD_IGNORE_SENDERS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const isIgnoredSender = address => {
    const a = String(address || '').toLowerCase();
    const domain = a.split('@')[1] || '';
    return ignored.some(i => a === i || domain === i || domain.endsWith(`.${i}`));
  };
  const processed = [];
  const skipped = [];
  const failed = [];

  try {
    const result = await processUnreadEmails(async (email) => {
      if (ownAddress && email.email.toLowerCase() === ownAddress) {
        skipped.push({ from: email.email, subject: email.subject, reason: 'own address' });
        return true;
      }
      // System/notification mail lands in the same inbox and would otherwise be retried as a
      // "lead" on every run it stays unread -- mark it read and move on instead.
      if (/no-?reply|mailer-daemon|notifications?@|calendar-notification|accounts\.google\.com/i.test(email.email)) {
        skipped.push({ from: email.email, subject: email.subject, reason: 'system sender' });
        return true;
      }

      // Newsletters and marketing emails are not leads, and neither is anything on the ignore list.
      if (email.bulk) {
        skipped.push({ from: email.email, subject: email.subject, reason: 'newsletter or marketing email' });
        return true;
      }
      if (isIgnoredSender(email.email)) {
        skipped.push({ from: email.email, subject: email.subject, reason: 'on the ignore list' });
        return true;
      }

      try {
        await createLead({
          fullName: email.fullName, email: email.email, companyName: email.subject,
          notes: email.snippet, leadSource: 'email'
        });
        processed.push({ from: email.email, subject: email.subject });
        return true;
      } catch (e) {
        console.error('check-email: createLead failed for', email.email, e.message);
        failed.push({ from: email.email, error: e.message });
        return false; // leave unread, retry next run
      }
    }, { budgetMs: Number(process.env.CHECK_EMAIL_BUDGET_MS) || 20000 });

    // The mailbox could not be read at all (Gmail did not answer, wrong password...): answer 503 so cron-job.org and
    // Sentry count this run as FAILED. One failed run is simply retried 5 minutes later; two in a row raise the alarm.
    const unreachable = result.checked === 0 && Boolean(result.timings && result.timings.problem);
    res.status(unreachable ? 503 : 200).json({
      mailProvider: provider(),
      checked: result.checked,
      processed: processed.length,
      details: processed,
      skipped,
      failed,
      ranOutOfTime: result.ranOutOfTime,
      ...(result.skipped ? { note: result.skipped } : {}),
      timings: result.timings
    });
  } catch (e) {
    console.error('check-email: could not read the inbox:', e);
    res.status(500).json({ error: 'Could not connect to the inbox', detail: e.message });
  }
};
module.exports = withSentry(withCheckIn('check-email', { schedule: { type: 'interval', value: 5, unit: 'minute' }, checkinMargin: 5, maxRuntime: 2, failureIssueThreshold: 2, recoveryThreshold: 1 }, module.exports));