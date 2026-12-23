const { createClient } = require('@supabase/supabase-js');
const { fillCoiPdf, storeDraftCoi } = require('./coi');
const { bookMeeting } = require('./booking');
const { explainScore } = require('./qualify');
const { fleetFromChat, cleanDate, fleetLines } = require('./fleet');
const { sendEmail } = require('./mail');
const { createOrUpdateContact } = require('./hubspot');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const APP = process.env.APP_DOMAIN || 'broker-ai-system-2026-8472.vercel.app';

// Skips an action already done for this contact in the last 2 hours (stops duplicate emails/bookings).
const DUP_WINDOW_MS = Number(process.env.DUP_WINDOW_MINUTES || 120) * 60 * 1000;
async function doneRecently(contactId, activityType) {
  const since = new Date(Date.now() - DUP_WINDOW_MS).toISOString();
  const { data } = await supabase.from('producer_activity').select('id')
    .eq('contact_id', contactId).eq('activity_type', activityType).gte('created_at', since).limit(1);
  return !!(data && data.length);
}

// The AI is told to give the exact ISO time. If it ever adds words around it, keep only the time itself.
function isoOf(value) {
  const m = String(value || '').match(/\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?/);
  return m ? m[0] : '';
}

// "Tuesday 1 December 2026, 09:00" in London time (handles summer time on its own).
function londonTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const p = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return `${p.weekday} ${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute}`;
}

async function handleAgentAction({ contactId, intent, data = {} }) {
  try {
    if (intent === 'coi_request')  return await handleCoiRequest({ contactId, data });
    if (intent === 'book_meeting') return await handleBookMeeting({ contactId, data });
    if (intent === 'new_business') return await handleQualifyLead({ contactId, data });
    return { skipped: true };
  } catch (e) {
    console.error(`handleAgentAction(${intent}) failed:`, e);
    await sendEmail({
      to: process.env.PRODUCER_EMAIL,
      subject: `AI agent action failed: ${intent}`,
      body: `The agent tried to handle "${intent}" and hit an error. Nothing was lost — the conversation is saved.\n\nError: ${e.message}\n\nCollected data:\n${JSON.stringify(data, null, 2)}`
    }).catch(() => {});
    return { error: e.message };
  }
}

async function handleCoiRequest({ contactId, data }) {
  const { data: contact } = await supabase.from('contacts').select('*').eq('id', contactId).single();
  const dupSince = new Date(Date.now() - DUP_WINDOW_MS).toISOString();
  const { data: dupCoi } = await supabase.from('coi_requests').select('id')
    .eq('contact_id', contactId).eq('certificate_holder_name', data.certHolderName).gte('created_at', dupSince).limit(1);
  if (dupCoi && dupCoi.length) return { ok: true, skipped: 'duplicate_coi' };

  const { data: policy } = await supabase.from('policies').select('*')
    .eq('contact_id', contactId).eq('status', 'active')
    .order('effective_date', { ascending: false }).limit(1).maybeSingle();

  // No policy on file usually means the caller isn't an existing client, or the book
  // hasn't been imported yet. Hand it to a human rather than dropping it.
  if (!policy) {
    await supabase.from('coi_requests').insert({
      contact_id: contactId,
      certificate_holder_name: data.certHolderName,
      certificate_holder_address: data.certHolderAddress,
      certificate_holder_email: data.certHolderEmail,
      project_description: data.projectDescription,
      status: 'pending_review', source: 'agent'
    });
    await sendEmail({
      to: process.env.PRODUCER_EMAIL,
      subject: `Certificate request — no active policy on file: ${contact?.company_name || contact?.full_name || 'unknown'}`,
      body: `A certificate was requested but there is no active policy in the system for this contact, so no draft could be generated.\nAsked by: ${data.fullName || '—'} (${data.email || 'no email given'})\n\nHolder: ${data.certHolderName}\nAddress: ${data.certHolderAddress}\nSend to: ${data.certHolderEmail || 'not captured'}\nProject: ${data.projectDescription || '—'}`
    });
    return { ok: true, noPolicy: true };
  }

  const { data: coiRequest, error } = await supabase.from('coi_requests').insert({
    contact_id: contactId,
    certificate_holder_name: data.certHolderName,
    certificate_holder_address: data.certHolderAddress,
    certificate_holder_email: data.certHolderEmail,
    project_description: data.projectDescription,
    policy_id: policy.id, status: 'pending_review', source: 'agent',
    requested_by_name: data.fullName || null, requested_by_email: data.email || null
  }).select().single();
  if (error) throw error;

  const pdfBuffer = await fillCoiPdf({
    policy, contact,
    certHolderName: data.certHolderName,
    certHolderAddress: data.certHolderAddress,
    projectDescription: data.projectDescription
  });
  await storeDraftCoi(pdfBuffer, coiRequest.id);   // saved privately; the review page makes a short-lived link
  const pdfUrl = `https://${APP}/api/coi/approve?id=${coiRequest.id}`;
  await supabase.from('coi_requests').update({ pdf_url: pdfUrl }).eq('id', coiRequest.id);

  await sendEmail({
    to: process.env.PRODUCER_EMAIL,
    subject: `Certificate ready for review: ${contact?.company_name || ''}`,
    body: `A draft certificate is ready. Nothing has been sent to anyone yet.

Insured: ${contact?.company_name || contact?.full_name}
Certificate holder: ${data.certHolderName}
Holder address: ${data.certHolderAddress}
Send to: ${data.certHolderEmail || 'NOT CAPTURED — you will need to send it manually'}
Policy: ${policy.carrier_name} ${policy.policy_number}

Draft worksheet: open it on the review page below (you will be asked for the dashboard password).

Review it here: https://${APP}/api/coi/approve?id=${coiRequest.id}`
  });

  return { ok: true, coiRequestId: coiRequest.id, pdfUrl };
}

async function handleBookMeeting({ contactId, data }) {
  if (await doneRecently(contactId, 'meeting_booked')) return { ok: true, skipped: 'already_booked' };
  const startIso = isoOf(data.chosenStartTimeIso);
  const result = await bookMeeting({
    attendeeName: data.attendeeName,
    attendeeEmail: data.attendeeEmail,
    startTimeIso: startIso,
    notes: data.notes
  });

  const booked = result.mode === 'booked';
  await supabase.from('contacts')
    .update({ status: booked ? 'meeting_booked' : 'qualified' })
    .eq('id', contactId);

  const when = startIso ? `${londonTime(startIso)} (UK time)` : (data.chosenStartTimeIso || data.preferredTimes || 'not specified');
  await sendEmail({
    to: process.env.PRODUCER_EMAIL,
    subject: booked
      ? `Meeting booked: ${data.attendeeName}`
      : `Meeting REQUEST (needs you to confirm): ${data.attendeeName}`,
    body: booked
      ? `Confirmed via Cal.com.\n\nWith: ${data.attendeeName} (${data.attendeeEmail})\nTime: ${when}\nNotes: ${data.notes || '—'}`
      : `The agent could not complete the booking automatically (${result.reason}), so it told them someone from the team would confirm by email. Please reach out.\n\nName: ${data.attendeeName}\nEmail: ${data.attendeeEmail}\nPreferred: ${when}\nNotes: ${data.notes || '—'}`
  });

  await supabase.from('producer_activity').insert({
    activity_type: 'meeting_booked', contact_id: contactId,
    details: { mode: result.mode, time: startIso || null }
  });

  return { ok: true, mode: result.mode };
}

async function handleQualifyLead({ contactId, data }) {
  if (await doneRecently(contactId, 'lead_qualified')) return { ok: true, skipped: 'already_qualified' };
  const { score, reasons } = explainScore(data);
  const fleet = fleetFromChat(data);
  const renewal = cleanDate(data.currentRenewalDate);

  await supabase.from('contacts')
    .update({ qualification_score: score, status: 'qualified', updated_at: new Date().toISOString(), ...(fleet ? { details: fleet } : {}), ...(renewal ? { current_renewal_date: renewal } : {}) })
    .eq('id', contactId);

  const { data: contact } = await supabase.from('contacts').select('*').eq('id', contactId).single();

  if (contact?.email) {
    await createOrUpdateContact({
      email: contact.email, fullName: contact.full_name, companyName: contact.company_name,
      phone: contact.phone, businessType: contact.business_type, qualificationScore: score
    })
      .then(id => supabase.from('contacts').update({ hubspot_contact_id: id }).eq('id', contactId))
      .catch(e => console.error('HubSpot sync failed:', e));
  }

  const cover = Array.isArray(data.linesOfBusiness) ? data.linesOfBusiness.join(', ') : (data.linesOfBusiness || '—');
  await sendEmail({
    to: process.env.PRODUCER_EMAIL,
    replyTo: contact?.email,
    subject: `Qualified lead: ${contact?.company_name || contact?.full_name || ''} (score ${score}/100)`,
    body: [
      'The AI agent qualified a new lead.',
      '',
      `Score: ${score}/100`,
      `Contact: ${contact?.full_name || '—'}`,
      `Email: ${contact?.email || '—'}`,
      `Phone: ${contact?.phone || data.phone || '—'}`,
      `Business: ${contact?.company_name || '—'} (${data.businessType || '—'})`,
      `Employees: ${data.employeeCount ?? '—'}`,
      `Cover wanted: ${cover}`,
      `Currently insured: ${data.currentlyInsured === false ? 'No' : data.currentlyInsured === true ? 'Yes' : '—'}`,
      `Contract requires cover: ${data.hasContractRequirement ? 'Yes' : 'No'}`,
      ...fleetLines(fleet, renewal),
      '',
      `Why ${score}/100: ${reasons.join('; ')}`,
      `Dashboard: https://${APP}/dashboard.html`
    ].join('\n')
  });

  await supabase.from('producer_activity').insert({
    activity_type: 'lead_qualified', contact_id: contactId, details: { score }
  });

  return { ok: true, score };
}

module.exports = { handleAgentAction };