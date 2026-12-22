// One email to the broker each morning: what needs attention today. Nothing to report = no email.
const DAY = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const ukDate = iso => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
  .format(new Date(`${String(iso).slice(0, 10)}T00:00:00Z`));
const ukWhen = v => new Date(v).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' });
const LABELS = { accident: 'accident or claim', complaint: 'complaint', human: 'wants a person' };
const who = r => (r && (r.company_name || r.full_name)) || '(no name)';

// One broken query must not stop the rest of the summary.
const rows = async query => {
  const { data, error } = await query;
  if (error) { console.warn('summary:', error.message); return []; }
  return data || [];
};

async function buildSummary(supabase, now = Date.now()) {
  const since = new Date(now - DAY).toISOString();
  const open = q => q.neq('status', 'client').neq('status', 'lost');
  const [urgent, waiting, leads, prospects, clients] = await Promise.all([
    rows(supabase.from('producer_activity').select('created_at, details').eq('activity_type', 'urgent_alert').gte('created_at', since).order('created_at', { ascending: false }).limit(10)),
    rows(supabase.from('coi_requests').select('certificate_holder_name, contacts(company_name, full_name)').eq('status', 'pending_review').limit(10)),
    rows(open(supabase.from('contacts').select('company_name, full_name, phone, qualification_score').gte('created_at', since)).order('qualification_score', { ascending: false }).limit(10)),
    rows(open(supabase.from('contacts').select('company_name, full_name, current_renewal_date').gte('current_renewal_date', isoDay(now)).lte('current_renewal_date', isoDay(now + 60 * DAY))).order('current_renewal_date', { ascending: true }).limit(10)),
    rows(supabase.from('policies').select('carrier_name, expiration_date, contacts(company_name, full_name)').eq('status', 'active').gte('expiration_date', isoDay(now)).lte('expiration_date', isoDay(now + 30 * DAY)).order('expiration_date', { ascending: true }).limit(10))
  ]);

  return [
    ['URGENT messages in the last 24 hours', urgent.map(u => {
      const d = u.details || {};
      return `${ukWhen(u.created_at)}: ${(d.kinds || []).map(k => LABELS[k] || k).join(' + ')}, ${d.name || d.company || 'website visitor'}${d.phone ? `, ${d.phone}` : ''}`;
    })],
    ['Evidence of insurance waiting for your approval', waiting.map(w => `${who(w.contacts)} → ${w.certificate_holder_name || '—'}`)],
    ['New enquiries in the last 24 hours, best first', leads.map(l => `${who(l)}, score ${l.qualification_score || 0}/100${l.phone ? `, ${l.phone}` : ''}`)],
    ['Prospects whose insurance renews in the next 60 days', prospects.map(p => `${who(p)}, ${ukDate(p.current_renewal_date)}`)],
    ['Client policies renewing in the next 30 days', clients.map(c => `${who(c.contacts)}, ${c.carrier_name || ''}, ${ukDate(c.expiration_date)}`)]
  ].filter(([, list]) => list.length);
}

async function morningSummary({ supabase, sendEmail, dryRun = false }) {
  if (!dryRun) {
    const today = `${isoDay(Date.now())}T00:00:00.000Z`;
    const already = await rows(supabase.from('producer_activity').select('id').eq('activity_type', 'morning_summary').gte('created_at', today).limit(1));
    if (already.length) return 'already_sent_today';
  }
  const sections = await buildSummary(supabase);
  if (!sections.length) return 'nothing_to_report';
  if (dryRun) return 'would_send';

  const app = process.env.APP_DOMAIN || 'broker-ai-system-2026-8472.vercel.app';
  const body = [
    'Good morning. Here is what needs you today.', '',
    ...sections.flatMap(([title, list]) => [`${title} (${list.length}${list.length === 10 ? ' or more' : ''})`, ...list.map(l => `- ${l}`), '']),
    `Dashboard: https://${app}/dashboard.html`
  ].join('\n');
  const date = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
  await sendEmail({ to: process.env.PRODUCER_EMAIL, subject: `Your morning summary, ${date}`, body });
  await supabase.from('producer_activity').insert({ activity_type: 'morning_summary', details: { sections: sections.length } });
  return 'sent';
}

module.exports = { morningSummary, buildSummary };