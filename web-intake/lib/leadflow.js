// A lead must reach the broker as soon as we know how to reach someone and what they need,
// even if they close the chat before answering every question. Later answers are saved on the
// record, and sent in ONE follow-up email when the assistant has finished asking.
const { fleetFromChat, cleanDate, fleetLines } = require('./fleet');
const { explainScore } = require('./qualify');

const given = v => v !== undefined && v !== null && v !== '';

// Everything the assistant has collected so far in this conversation.
function everything(history, current = {}) {
  const out = {};
  for (const source of [...history.map(h => h.raw && h.raw.collected_data), current]) {
    for (const [k, v] of Object.entries(source || {})) if (given(v)) out[k] = v;
  }
  return out;
}

const hasLines = d => (Array.isArray(d.linesOfBusiness) ? d.linesOfBusiness.length > 0 : Boolean(d.linesOfBusiness));
const enough = d => Boolean((d.email || d.phone) && (hasLines(d) || d.businessType));

// The facts a broker cares about. Used to notice when something new was said.
function facts(d) {
  return [
    d.fullName ? `Name: ${d.fullName}` : '',
    d.companyName ? `Company: ${d.companyName}` : '',
    d.phone ? `Phone: ${d.phone}` : '',
    given(d.employeeCount) ? `Employees: ${d.employeeCount}` : '',
    d.currentlyInsured === false ? 'Currently insured: No' : d.currentlyInsured === true ? 'Currently insured: Yes' : '',
    ...fleetLines(fleetFromChat(d), cleanDate(d.currentRenewalDate))
  ].filter(Boolean);
}

function database() {
  const { createClient } = require('@supabase/supabase-js');
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

async function saveDetails(contactId, d, db) {
  const { data: row } = await db.from('contacts').select('full_name, company_name, phone, business_type').eq('id', contactId).maybeSingle();
  const fleet = fleetFromChat(d);
  const renewal = cleanDate(d.currentRenewalDate);
  const fill = (column, value) => (value && row && !row[column] ? { [column]: String(value).slice(0, 200) } : {});
  const { error } = await db.from('contacts').update({
    qualification_score: explainScore(d).score, updated_at: new Date().toISOString(),
    ...(fleet ? { details: fleet } : {}), ...(renewal ? { current_renewal_date: renewal } : {}),
    ...fill('full_name', d.fullName), ...fill('company_name', d.companyName),
    ...fill('phone', d.phone), ...fill('business_type', d.businessType)
  }).eq('id', contactId);
  if (error) console.warn('lead: could not save the new details:', error.message);
}

const inTime = (promise, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out')), ms);
  Promise.resolve(promise).then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});

// Returns the marks to keep on this message: {} or { leadFacts } or { leadMore }.
async function handleLead({ history = [], parsed, contactId, act }, deps = {}) {
  // Existing clients asking for evidence of insurance are not leads.
  const newBusiness = parsed.intent === 'new_business' || history.some(h => h.raw && h.raw.intent === 'new_business');
  if (!contactId || !newBusiness || parsed.intent === 'coi_request') return {};
  const d = everything(history, parsed.collected_data);
  const sent = history.find(h => h.leadFacts);

  try {
    if (!sent) {
      if (!enough(d)) return {};
      const result = await inTime(act({ contactId, intent: 'new_business', data: d }), 12000);
      if (!result || result.error) return {};        // not sent: try again on the next message
      return { leadFacts: facts(d) };
    }

    const added = facts(d).filter(f => !sent.leadFacts.includes(f));
    if (!added.length) return {};
    await inTime(saveDetails(contactId, d, deps.db || database()), 4000);

    // Also send it as soon as a phone number arrives: the visitor may leave before the last question.
    const gotPhone = added.some(f => f.startsWith('Phone:'));
    if (!(parsed.ready_to_act || gotPhone) || history.some(h => h.leadMore)) return {};
    const send = deps.send || require('./mail').sendEmail;
    await inTime(send({
      to: process.env.PRODUCER_EMAIL,
      replyTo: d.email,
      subject: `More details: ${d.companyName || d.fullName || d.email || d.phone}`,
      body: ['The assistant collected more after the first lead email. Later answers show on the dashboard.', '',
        `Contact: ${d.fullName || '—'} - ${d.email || '—'} - ${d.phone || '—'}`, '',
        'New since the first email:', ...added.map(a => `- ${a}`), '',
        `Score now: ${explainScore(d).score}/100`].join('\n')
    }), 8000);
    return { leadMore: true };
  } catch (e) {
    console.error('lead flow failed:', e.message);
    return {};
  }
}

module.exports = { handleLead, facts, enough };