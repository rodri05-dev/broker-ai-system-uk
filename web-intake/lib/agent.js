const { createClient } = require('@supabase/supabase-js');
const { groqChat, parseAgentJson } = require('./groq');
const { retrieveContext } = require('./kb');
const { buildSystemPrompt } = require('./prompt');
const { handleAgentAction } = require('./actions');
const { getAvailableSlots } = require('./booking');
const { handleUrgent } = require('./urgent');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const MEETING_RE = /meeting|book|schedul|appointment|speak to someone|talk to someone|call me/i;
const CLOSING = ['end_conversation', 'transfer_human'];

const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, new Promise(r => setTimeout(() => r(fallback), ms))]);

// Escape % and _ so they are matched literally inside ILIKE.
const esc = s => s.replace(/[\\%_]/g, '\\$&');

// Someone who tells us they have NO cover is new business, even when a contractor wants proof of insurance.
// A certificate can only be prepared for an existing client, so the AI must never ask them for certificate holder details.
const NO_COVER_RE = /\b(?:no|zero)\s+(?:current\s+|existing\s+|valid\s+)?(?:cover|insurance|policy)\b(?!\s+(?:claims?|issues?|problems?))|\b(?:don'?t|do not|doesn'?t|does not|haven'?t|have not|hasn'?t|has not|not got|never had)\s+(?:currently\s+|yet\s+)?(?:got\s+|have\s+|had\s+)?(?:any\s+|a\s+)?(?:current\s+)?(?:cover|insurance|policy)\b|\b(?:not|isn'?t|aren'?t)\s+(?:currently\s+)?(?:insured|covered)\b|\buninsured\b/i;
const NO_COVER_NOTE = ' This person has told us they have NO cover at the moment, so this is a NEW BUSINESS enquiry. Use the intent new_business and never coi_request. If a contractor or client needs proof of insurance, set hasContractRequirement to true. Do NOT mention certificate holders and do NOT ask for certificate holder details. Ask only for what is still missing from: what the business does, which cover they need, their full name, their email address. If you have all of those, say you are passing it to the team and offer a short call.';
const CONTRACT_RE = /contractor|contract\b|tender|proof of insurance|evidence of insurance|before we start/i;
const askedForCertificate = p => Boolean(p) && (p.intent === 'coi_request' || /certificate holder/i.test(String(p.reply || '')));

// Everything the AI has collected in earlier turns, plus this turn.
function collectedSoFar(history, current) {
  const out = {};
  for (const h of history) if (h.role === 'assistant' && h.raw && h.raw.collected_data) Object.assign(out, flattenData(h.raw.collected_data));
  return Object.assign(out, current || {});
}

const listWords = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

// The answer the system gives itself when the AI keeps mixing up a new customer with a certificate request.
function newBusinessAnswer(history, current, userTexts) {
  const data = collectedSoFar(history, current);
  const who = identityFrom(data);
  const lines = Array.isArray(data.linesOfBusiness) ? data.linesOfBusiness : (data.linesOfBusiness ? [data.linesOfBusiness] : []);
  const contract = userTexts.some(t => CONTRACT_RE.test(String(t || '')));
  const missing = [];
  if (!data.businessType && !who.businessType) missing.push('what the business does');
  if (!lines.length) missing.push('which cover you need');
  if (!who.fullName) missing.push('your full name');
  if (!who.email) missing.push('your email address');
  const collected = { ...data, currentlyInsured: false, ...(contract ? { hasContractRequirement: true } : {}) };
  const first = who.fullName ? who.fullName.split(' ')[0] : '';
  const noted = contract ? "I've noted that you need cover, and that your contractor needs proof of insurance first." : "I've noted that you need cover.";
  if (missing.length) {
    return { reply: `Thanks${first ? ` ${first}` : ''}. ${noted} To pass this to the team I just need ${listWords(missing)}.`, intent: 'new_business', collected_data: collected, ready_to_act: false };
  }
  return { reply: `Thanks${first ? ` ${first}` : ''}. ${noted} I'm passing this to the team now. Would you like me to book a short call with one of them?`, intent: 'new_business', collected_data: collected, ready_to_act: true };
}

// "Tue 1 Dec, 09:00" in London time (handles summer time on its own).
function londonSlot(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const p = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return `${iso} = ${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} London time`;
}

// ---------------------------------------------------------------------------
// Working out WHO is talking. The model names its fields however it likes
// (email, callerEmail, requesterEmail...), so we look at key NAMES, not an exact list.
// Anything that belongs to the certificate holder is ignored.
// ---------------------------------------------------------------------------
const HOLDER_KEY = /^(cert(ificate)?holder|holder)/i;

const flat = (obj, prefix = '') =>
  Object.entries(obj && typeof obj === 'object' ? obj : {}).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) ? flat(v, prefix + k) : [[prefix + k, v]]);

function pickValue(collected, test) {
  for (const [key, val] of flat(collected)) {
    if (HOLDER_KEY.test(key) || typeof val !== 'string') continue;
    const v = val.trim();
    if (!v || /^(true|false)$/i.test(v)) continue;
    if (test(key.toLowerCase())) return v;
  }
  return null;
}

function identityFrom(collected) {
  const isContactField = k => /email|phone|mobile|address|type/.test(k);
  return {
    email: (pickValue(collected, k => k.includes('email')) || '').toLowerCase() || null,
    phone: pickValue(collected, k => /phone|mobile/.test(k)),
    companyName: pickValue(collected, k => !isContactField(k) && /company|business|insured|organi[sz]ation/.test(k)),
    fullName: pickValue(collected, k => /name$/.test(k) && !/company|business|insured|project|carrier|policy/.test(k)),
    businessType: pickValue(collected, k => k === 'businesstype')
  };
}

// The AI sometimes puts details inside a sub-object like "new_business": {...}.
// This lifts them out, so every other file finds them in one flat list.
function flattenData(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flattenData(v));
    else out[k] = v;
  }
  return out;
}

async function getOrCreateSession(sessionToken, channel = 'chat') {
  const { data: existing } = await supabase
    .from('chat_sessions').select('*').eq('session_token', sessionToken).maybeSingle();
  if (existing) return existing;

  const { data: created, error } = await supabase
    .from('chat_sessions')
    .insert({ session_token: sessionToken, channel, transcript: [] })
    .select().single();
  if (error) throw error;
  return created;
}

// Web chat and web voice have no caller ID, so there is nobody to attach the
// conversation to until the person actually tells us who they are.
// One browser can be used by two people. A new name AND a new email means someone else is talking,
// so their request must not be filed under the first person.
async function otherPerson(contactId, collected) {
  const { email, fullName, companyName } = identityFrom(collected);
  if (!email || !fullName) return false;
  const { data } = await supabase.from('contacts').select('email, full_name, company_name').eq('id', contactId).maybeSingle();
  if (!data || !data.email || !data.full_name) return false;
  const tidy = s => String(s || '').toLowerCase().replace(/\b(ltd|limited|llp|plc)\b/g, '').replace(/[^a-z0-9]/g, '');
  if (companyName && data.company_name && tidy(companyName) === tidy(data.company_name)) return false;   // same firm
  const [was, now] = [tidy(data.full_name), tidy(fullName)];
  return data.email.toLowerCase() !== email && !was.includes(now) && !now.includes(was);
}

async function ensureContact(session, collected = {}, leadSource) {
  if (session.contact_id && !(await otherPerson(session.contact_id, collected))) return session.contact_id;

  const { email, phone, companyName, fullName, businessType } = identityFrom(collected);
  if (!email && !fullName && !phone && !companyName) return null;

  const link = async id => {
    await supabase.from('chat_sessions').update({ contact_id: id }).eq('id', session.id);
    session.contact_id = id;
    return id;
  };

  // 1. Same email (any capitalisation) = same person.
  if (email) {
    const { data: byEmail } = await supabase.from('contacts').select('id')
      .ilike('email', esc(email)).limit(1).maybeSingle();
    if (byEmail) return link(byEmail.id);
  }

  // 2. Same company name — only when exactly one contact has it, so we never guess.
  if (companyName) {
    const { data: byName } = await supabase.from('contacts').select('id')
      .ilike('company_name', esc(companyName)).limit(2);
    if (byName && byName.length === 1) return link(byName[0].id);
  }

  // 3. Nobody we know — create a new contact.
  const { data: contact, error } = await supabase.from('contacts').insert({
    email, full_name: fullName, phone, company_name: companyName,
    business_type: businessType,
    lead_source: leadSource, status: 'new'
  }).select().single();
  if (error || !contact) { console.error('Contact create failed:', error); return null; }
  return link(contact.id);
}

async function runAgentTurn({ session, userText, leadSource = 'chat' }) {
  const kbContext = await withTimeout(retrieveContext(userText), 4000, '');

  let slotContext = '';
  if (MEETING_RE.test(userText) || ['new_business', 'book_meeting'].includes(session.intent)) {
    const slots = await withTimeout(getAvailableSlots(), 4000, null);
    if (slots && slots.length) {
      slotContext = `\nReal open meeting times. Each line is: the exact ISO time = the same time in London. Offer ONLY these times, and say the London time to the person. In collected_data.chosenStartTimeIso put ONLY the exact ISO part before the "=" sign:\n${slots.map(londonSlot).join('\n')}`;
    } else {
      slotContext = `\nOnline booking is unavailable right now. If they want a meeting, collect their name, email and the times that suit them, then say someone from the team will confirm the exact slot by email.`;
    }
  }

  const history = session.transcript || [];
  const noCover = [...history.filter(h => h.role === 'user').map(h => h.text), userText].some(t => NO_COVER_RE.test(String(t || '')));
  const messages = [
    {
      role: 'system',
      content: buildSystemPrompt({
        brokerName: process.env.BROKER_NAME || 'the agency',
        ragContext: kbContext + slotContext,
        notes: noCover ? NO_COVER_NOTE : ''
      })
    },
    // keep the last 12 turns — enough context, no runaway token bill
    ...history.slice(-12).map(h => ({
      role: h.role,
      content: h.role === 'assistant' ? JSON.stringify(h.raw || { reply: h.text }) : h.text
    })),
    { role: 'user', content: userText }
  ];

  let parsed = parseAgentJson(await groqChat(messages, { json: true }));
  const now = new Date().toISOString();
  parsed.collected_data = flattenData(parsed.collected_data);
  // Safety net: someone with no cover is not asking for a certificate. If the AI still treats them that way,
  // ask it again with one clear instruction; if it still gets it wrong, the system answers itself.
  if (noCover && askedForCertificate(parsed)) {
    console.warn('agent: the AI mixed up a new customer with a certificate request, correcting it');
    const userTexts = [...history.filter(h => h.role === 'user').map(h => h.text), userText];
    let better = null;
    try {
      const retry = messages.slice(0, -1).concat({ role: 'user', content: `${userText}\n\n[Instruction for the assistant, not from the customer:${NO_COVER_NOTE}]` });
      better = parseAgentJson(await groqChat(retry, { json: true }));
      better.collected_data = flattenData(better.collected_data);
    } catch (e) { console.error('agent: second try failed:', e.message); }
    if (!better || askedForCertificate(better)) better = newBusinessAnswer(history, parsed.collected_data, userTexts);
    better.intent = 'new_business';
    parsed = better;
  }

  const cd = parsed.collected_data;
  const ph = cd.phone || cd.phoneNumber || cd.phone_number || cd.contactPhone || cd.callbackNumber;
  if (ph) cd.phone = ph;

  const contactId = await ensureContact(session, parsed.collected_data, leadSource);
  const d = parsed.collected_data && typeof parsed.collected_data === 'object' ? parsed.collected_data : {};

  // Safety net: the model sometimes keeps asking questions even though it already has a complete
  // certificate request. If everything the certificate needs is there, act anyway.
  let shouldAct = parsed.ready_to_act;
  if (!shouldAct && parsed.intent === 'coi_request' && d.certHolderName && d.certHolderAddress && d.certHolderEmail) {
    shouldAct = true;
  }

  // Run each action once per conversation — the model often repeats ready_to_act on later turns.
  const actionKey = [parsed.intent, d.certHolderName, d.certHolderAddress, d.chosenStartTimeIso]
    .map(x => String(x || '').toLowerCase().trim()).join('|');
  const alreadyDone = history.some(h => h.acted === actionKey);
  const willAct = Boolean(shouldAct && contactId && !alreadyDone && parsed.intent !== 'new_business');

  // When we ARE acting on a certificate request, tell the person plainly what is happening,
  // whatever the model wrote (it sometimes asks about cover even though it has everything).
  if (willAct && parsed.intent === 'coi_request') {
    parsed.reply = "Thanks — I have everything I need. I've passed your request to our team. Nothing is sent until someone has checked it.";
  }

  // Accident, complaint or "I want a person": email the broker now.
  const urgent = await handleUrgent({ history, userText, parsed, leadSource, contactId });
  const lead = await require('./leadflow').handleLead({ history, parsed, contactId, act: handleAgentAction });
  if (urgent.reply) parsed.reply = urgent.reply;

  const transcript = [
    ...history,
    { role: 'user', text: userText, at: now },
    { role: 'assistant', text: parsed.reply, raw: parsed, at: now, ...(willAct ? { acted: actionKey } : {}), ...(urgent.sent ? { alerted: urgent.sent } : {}), ...lead }
  ];

  // Shows up in Vercel -> Logs. willAct=false with shouldAct=true and contactId=null means
  // the agent was ready but could not tell which client is asking.
  console.log('agent turn', JSON.stringify({
    intent: parsed.intent, ready: parsed.ready_to_act, shouldAct, contactId, alreadyDone, willAct,
    keys: Object.keys(d)
  }));

  await supabase.from('chat_sessions').update({
    transcript,
    intent: parsed.intent,
    status: CLOSING.includes(parsed.intent) ? 'closed' : 'active',
    updated_at: now
  }).eq('id', session.id);

  session.transcript = transcript;
  session.intent = parsed.intent;

  if (willAct) {
    // Awaited deliberately. Vercel can freeze the function the instant the response
    // is sent, so a fire-and-forget promise here silently never finishes.
    await withTimeout(
      handleAgentAction({ contactId, intent: parsed.intent, data: d })
        .catch(e => { console.error('Agent action failed:', e); return null; }),
      12000,
      { timedOut: true }
    );
  }

  return parsed;
}

module.exports = { getOrCreateSession, runAgentTurn, withTimeout };