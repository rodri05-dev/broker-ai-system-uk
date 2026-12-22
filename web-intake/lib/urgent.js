// Messages that cannot wait: an accident or claim, a complaint, or someone asking for a person.
// The AI's "urgent" answer is used first. The word rules below are the backup if it misses one.

const HYPOTHETICAL = /^\s*(?:(?:and|but|so|also)\s+)?(?:if|what if|what happens if|in case|would|are we covered|do you cover)\b/i;
const OLD = /\b(?:last year|years? ago|in 20[12]\d)\b/i;
const ACCIDENT = [
  /\b(?:had|been in|been involved in)\s+(?:an?\s+)?(?:(?:bad|serious|small|road)\s+)?(?:accident|crash|collision)\b/i,
  /\b(?:our|my|the)\s+[\w-]+(?:\s+[\w-]+){0,2}?(?:\s+(?:has|have|was|were|is|got)|['’]s|['’]ve)\s+(?:just\s+)?(?:been\s+)?(?:in an accident|crashed|written off|stolen|broken into|damaged|on fire|flooded|vandalised|overturned)\b/i,
  /\bwe(?:['’]ve| have| were)?\s+(?:just\s+)?(?:been\s+)?(?:broken into|burgled|robbed|flooded)\b/i,
  /\b(?:make|report|start|submit|raise)\s+(?:a|an)\s+(?:new\s+)?claim\b/i,
  /\b(?:someone|somebody|driver|employee|worker)\b[^,]{0,30}\b(?:is|was|has been|got|been)\s+(?:badly\s+)?(?:injured|hurt)\b/i
];
const COMPLAINT = /(?<!\bno )\b(?:complain|complaint|complaints|complaining|not happy|unhappy|not satisfied|dissatisfied|unacceptable|appalling|(?:poor|terrible|awful) service|fed up|furious)\b/i;
const OTHER_FIRM = /\b(?:current|existing|previous|old|other|last)\s+(?:broker|insurer|provider)\b/i;
const HUMAN = [
  /\b(?:speak|talk)\s+(?:to|with)\s+(?:a\s+|an\s+)?(?:real\s+)?(?:person|human|someone|somebody|member of (?:the |your )?(?:team|staff))\b/i,
  /\b(?:call|ring|phone)\s+me\s+(?:back|now|urgently|asap)\b/i,
  /(?<!\bnot )\b(?:urgent|urgently|emergency)\b/i
];
const LABELS = { accident: 'accident or claim', complaint: 'complaint', human: 'wants a person' };

function detect(userText, aiFlag, intent) {
  const sentences = String(userText || '').split(/[.!?\n]+/).filter(s => s.trim() && !HYPOTHETICAL.test(s));
  const kinds = [];
  if (aiFlag === 'accident' || sentences.some(s => !OLD.test(s) && ACCIDENT.some(r => r.test(s)))) kinds.push('accident');
  if (aiFlag === 'complaint' || sentences.some(s => COMPLAINT.test(s) && !OTHER_FIRM.test(s))) kinds.push('complaint');
  if (aiFlag === 'human' || intent === 'transfer_human' || sentences.some(s => HUMAN.some(r => r.test(s)))) kinds.push('human');
  return kinds;
}

function details(history, userText, collected) {
  const data = {};
  for (const h of history) Object.assign(data, h.raw && h.raw.collected_data);
  Object.assign(data, collected);
  const said = [...history.filter(h => h.role === 'user').map(h => h.text), userText];
  const find = re => (said.join('\n').match(re) || [])[0] || '';
  return {
    name: data.fullName || data.attendeeName || '',
    company: data.companyName || '',
    phone: data.phone || find(/(?:\+44\s?|\b0)\d[\d -]{7,12}\d/),
    email: data.email || data.attendeeEmail || find(/[^\s@<>,;]+@[^\s@<>,;]+\.[A-Za-z]{2,}/),
    said
  };
}

// The reply only says the team was told when the email really went.
function replyFor(kinds, d, sent) {
  const ask = d.phone || d.email ? '' : ' What is the best phone number to reach you on?';
  const safety = kinds.includes('accident') ? ' If anyone is hurt or in danger, call 999 now.' : '';
  if (!sent) return `Sorry, I could not reach the team from this chat.${safety} Please phone our office now.`;
  if (kinds.includes('accident')) return `I'm sorry to hear that. I've flagged this to our team as urgent.${safety} If it can't wait, also phone our office or your insurer's claims line.${ask}`;
  if (kinds.includes('complaint')) return `I'm sorry to hear that. I've flagged your message to our team so a person can deal with it.${ask}`;
  return `I've asked someone from our team to get in touch.${ask}`;
}

const timeout = (promise, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out')), ms);
  Promise.resolve(promise).then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});

async function saveRecord(contactId, info) {
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { error } = await supabase.from('producer_activity')
    .insert({ activity_type: 'urgent_alert', contact_id: contactId || null, details: info });
  if (error) throw new Error(error.message);
}

// Returns {} when there is nothing to do, otherwise { reply, sent }.
async function handleUrgent({ history = [], userText, parsed, leadSource, contactId }, deps = {}) {
  const found = detect(userText, parsed.urgent, parsed.intent);
  const before = history.flatMap(h => h.alerted || []);
  const d = details(history, userText, parsed.collected_data || {});
  const reach = Boolean(d.phone || d.email);

  let fresh = found.filter(k => !before.includes(k));
  if (before.length && fresh.every(k => k === 'human')) fresh = [];       // the team already knows
  const update = !fresh.length && before.length > 0 && !before.includes('reach') && reach;
  if (!fresh.length && !update) return {};

  const kinds = [...new Set([...before.filter(k => k !== 'reach'), ...fresh])];
  const what = kinds.map(k => LABELS[k]).join(' + ');
  const body = [
    update ? 'Contact details for an urgent message you already received.' : 'A visitor needs a person. Please read this now.',
    '',
    `What: ${what}`,
    `Name: ${d.name || '—'}`,
    `Business: ${d.company || '—'}`,
    `Phone: ${d.phone || 'not given yet'}`,
    `Email: ${d.email || 'not given yet'}`,
    `Came from: ${leadSource === 'voice_web' ? 'website voice' : 'website chat'}`,
    `Time (UK): ${new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' })}`,
    '',
    'Their words:',
    ...d.said.slice(-4).map(t => `- ${String(t).slice(0, 500)}`),
    '',
    kinds.includes('complaint') ? 'If this is a complaint, your complaint time limits may have started. Please log it.' : '',
    'The assistant gave no advice and did not say whether anything is covered.'
  ].join('\n');

  try {
    const send = deps.send || require('./mail').sendEmail;
    await timeout(send({
      to: process.env.PRODUCER_EMAIL,
      replyTo: d.email || undefined,
      subject: `URGENT: ${what} – ${d.name || d.company || 'website visitor'}`,
      body
    }), 8000);
  } catch (e) {
    console.error('URGENT alert NOT sent:', e.message);
    return { reply: replyFor(kinds, d, false), sent: null };
  }

  try { await timeout((deps.log || saveRecord)(contactId, { kinds, ...d, said: d.said.slice(-4) }), 3000); }
  catch (e) { console.warn('urgent: alert sent but not recorded:', e.message); }

  const reply = update ? "Thanks, I've added your details to the urgent message." : replyFor(kinds, d, true);
  return { reply, sent: [...fresh, ...(reach ? ['reach'] : [])] };
}

module.exports = { handleUrgent, detect };