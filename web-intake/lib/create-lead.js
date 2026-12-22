const { createClient } = require('@supabase/supabase-js');
const { createOrUpdateContact } = require('./hubspot');
const { sendEmail } = require('./mail');
const { explainScore } = require('./qualify');
const { cleanFleet, cleanDate, fleetLines } = require('./fleet');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve(fallback), ms))
  ]);
}

const clip = (v, n = 200) => (v === undefined || v === null ? v : String(v).slice(0, n));

// Shared by the web form (api/submit-lead.js) and the inbox checker (api/cron/check-email.js)
// so there's exactly one place that decides what "a new lead came in" means -- and so the
// inbox checker never has to make an HTTP call back to its own deployment to do it.
async function createLead(input) {
  const { leadSource, renewalDate, fleet } = input;
  const companyName = clip(input.companyName), fullName = clip(input.fullName), email = clip(input.email);
  const phone = clip(input.phone, 40), businessType = clip(input.businessType), notes = clip(input.notes, 2000);
  const linesOfBusiness = Array.isArray(input.linesOfBusiness) ? input.linesOfBusiness.slice(0, 10).map(l => clip(l, 60))
    : (input.linesOfBusiness ? [clip(input.linesOfBusiness, 60)] : []);

  // Fleet answers, plus employees and turnover (asked of everyone).
  const extras = cleanFleet({ employeeCount: input.employeeCount, annualTurnover: input.annualTurnover });
  const fleetOnly = cleanFleet(fleet);
  const fleetDetails = fleetOnly || extras ? { ...(fleetOnly || {}), ...(extras || {}) } : null;
  const employees = extras && extras.employees != null ? extras.employees : null;
  const renewal = cleanDate(renewalDate);
  const { score, reasons } = explainScore({
    businessType, linesOfBusiness, fullName, email, phone, currentRenewalDate: renewal, employeeCount: employees, ...(fleetDetails || {})
  });

  const base = {
    company_name: companyName || null, full_name: fullName || null, email: email || null, phone: phone || null,
    business_type: businessType || null, lines_of_business: linesOfBusiness.length ? linesOfBusiness : null,
    lead_source: leadSource || 'web_form', status: 'new', qualification_score: score
  };
  let { data: contact, error } = await supabase.from('contacts')
    .insert({ ...base, details: fleetDetails, current_renewal_date: renewal }).select().single();
  if (error && /column|schema cache/i.test(error.message || '')) {
    // The two new columns are not in the database yet. Save the lead without them rather than lose it.
    console.warn('createLead: new columns missing, saving without fleet details (run the SQL):', error.message);
    ({ data: contact, error } = await supabase.from('contacts').insert(base).select().single());
  }
  if (error) {
    console.error('createLead: Supabase insert failed:', error.message);
    throw error;
  }
  console.log(`createLead: saved contact ${contact.id} (${leadSource})`);

  const extra = [...(employees != null ? [`Employees: ${employees}`] : []), ...fleetLines(fleetDetails, renewal)];

  // HubSpot sync and the producer notification run in parallel and are each capped at a few
  // seconds -- the lead is already safely in Supabase by this point, so a slow or down external
  // service can't hold up the response.
  const [hubspotResult, emailResult] = await Promise.all([
    withTimeout(
      createOrUpdateContact({ email, fullName, companyName, phone, businessType, linesOfBusiness, qualificationScore: score, enquiryDetails: extra.join('\n') || undefined })
        .then(id => ({ ok: true, id }))
        .catch(e => ({ ok: false, error: e.message })),
      5000,
      { ok: false, error: 'timed out' }
    ),
    withTimeout(
      sendEmail({
        to: process.env.PRODUCER_EMAIL,
        replyTo: email,
        subject: `New lead: ${companyName || fullName || email} (score ${score}/100)`,
        body: [
          `Source: ${leadSource || 'web form'}`,
          `Business: ${companyName || '-'}`,
          `Contact: ${fullName || '-'} - ${email || '-'} - ${phone || '-'}`,
          `Type: ${businessType || '-'}`,
          `Cover: ${linesOfBusiness.join(', ') || '-'}`,
          ...extra,
          `Notes: ${notes || '-'}`,
          '',
          `Why ${score}/100: ${reasons.join('; ') || 'not much information yet'}`,
          `Dashboard: https://${process.env.APP_DOMAIN || 'broker-ai-system-2026-8472.vercel.app'}/dashboard.html`
        ].join('\n')
      }).then(() => ({ ok: true })).catch(e => ({ ok: false, error: e.message })),
      8000,
      { ok: false, error: 'timed out' }
    )
  ]);

  if (hubspotResult.ok) {
    await supabase.from('contacts').update({ hubspot_contact_id: hubspotResult.id }).eq('id', contact.id);
  } else {
    console.warn('createLead: HubSpot sync skipped:', hubspotResult.error);
  }
  if (!emailResult.ok) console.warn('createLead: producer notification skipped:', emailResult.error);

  return { contactId: contact.id, hubspotSynced: hubspotResult.ok, notified: emailResult.ok };
}

module.exports = { createLead };