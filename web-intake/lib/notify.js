// Emails the broker about something that needs attention. One email per `key` per `dedupeHours`,
// so a problem that keeps happening does not fill the inbox. It never throws: an alert must not break real work.
const { supabase } = require('./db');
const { sendAlertEmail } = require('./mail');

async function alertOwner({ level = 'info', key, dedupeHours = 24, headline, lines = [] }) {
  let recordId = null;
  try {
    const type = `alert:${key || 'general'}`;
    if (key) {
      const since = new Date(Date.now() - dedupeHours * 3600 * 1000).toISOString();
      const { data } = await supabase.from('producer_activity').select('id')
        .eq('activity_type', type).gte('created_at', since).limit(1);
      if (data && data.length) return false;                       // already told them recently
    }
    // Write the record first, so two runs at the same moment are unlikely to both send.
    const rec = await supabase.from('producer_activity').insert({ activity_type: type, details: { level, headline } }).select('id');
    recordId = rec && rec.data && rec.data[0] ? rec.data[0].id : null;

    await sendAlertEmail({
      to: process.env.PRODUCER_EMAIL,
      subject: `[Broker AI] ${headline}`,
      body: [headline, '', ...lines].join('\n')
    });
    return true;
  } catch (e) {
    console.error('alertOwner failed:', e.message);
    // The email did not go out, so do not let the "already told them" record silence the next try.
    if (recordId) await supabase.from('producer_activity').delete().eq('id', recordId).then(() => {}, () => {});
    return false;
  }
}

module.exports = { alertOwner };