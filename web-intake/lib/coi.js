const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const TEMPLATE_PATH = path.join(process.cwd(), 'templates', 'coi-template.pdf');
// Drafts are kept in a PRIVATE bucket. Nobody can open one without a short-lived link made by the review page.
const DRAFT_BUCKET = 'private-drafts';

// ---- small helpers (UK style) ----------------------------------------------
// The standard PDF font cannot print every character (for example Polish letters). Accents are
// removed and anything else it cannot print becomes "?", so a name can never crash the draft.
function safe(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E\xA3\u2013\u2014]/g, '?')
    .trim();
}

// Splits long text into lines of at most `max` characters (at spaces), at most `maxLines` lines.
function wrap(text, max = 82, maxLines = 4) {
  const words = safe(text).split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= max) { cur = next; continue; }
    if (cur) lines.push(cur);
    cur = w.length > max ? `${w.slice(0, max - 3)}...` : w;
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, max - 3)}...`;
  }
  return lines.length ? lines : ['—'];
}

// "31 Dec 2026" from "2026-12-31" (the database date). Anything else is shown as it came.
function ukDate(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return value ? String(value) : '—';
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
    .format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
}

// "£1,000,000" from 1000000.
function pounds(value) {
  if (value === null || value === undefined || value === '' || isNaN(Number(value))) return '—';
  return `£${Number(value).toLocaleString('en-GB')}`;
}

// "public_liability" becomes "Public liability".
const CLASS_WORDS = {
  public_liability: 'Public liability', employers_liability: "Employers' liability",
  professional_indemnity: 'Professional indemnity', commercial_motor: 'Commercial motor',
  commercial_motor_and_fleet: 'Commercial motor and fleet', fleet: 'Fleet',
  contractors_all_risks: "Contractors' all risks", commercial_property: 'Commercial property',
  cyber: 'Cyber', general_liability: 'General liability'
};
function classWords(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (CLASS_WORDS[key]) return CLASS_WORDS[key];
  const text = String(value || '').replace(/_/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1).toLowerCase() : '—';
}

const londonNow = () => new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' });

async function fillCoiPdf(payload) {
  if (fs.existsSync(TEMPLATE_PATH)) {
    try { return await fillFromTemplate(payload); }
    catch (e) { console.warn('Template fill failed, using generated draft instead:', e.message); }
  }
  return buildDraftPdf(payload);
}

// --- Path A: the broker gave you a real fillable certificate template (PDF) ---
async function fillFromTemplate({ policy, contact, certHolderName, certHolderAddress, projectDescription }) {
  const pdfDoc = await PDFDocument.load(fs.readFileSync(TEMPLATE_PATH));
  const form = pdfDoc.getForm();
  const set = (field, value) => {
    try { form.getTextField(field).setText(String(value ?? '')); }
    catch { console.warn(`Certificate field not found: ${field}`); }
  };

  // EDIT these left-hand names to match the field names in the broker's template.
  set('InsuredName', contact.company_name);
  set('InsuredAddress', contact.address || '');
  set('CertificateHolderName', certHolderName);
  set('CertificateHolderAddress', certHolderAddress);
  set('DescriptionOfOperations', projectDescription || '');
  set('InsurerName', policy.carrier_name);
  set('PolicyNumber', policy.policy_number);
  set('PolicyEffectiveDate', ukDate(policy.effective_date));
  set('PolicyExpirationDate', ukDate(policy.expiration_date));
  set('EachOccurrenceLimit', pounds(policy.each_occurrence_limit));
  set('GeneralAggregateLimit', pounds(policy.general_aggregate_limit));
  set('CertificateDate', new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/London' }));

  form.flatten();
  return Buffer.from(await pdfDoc.save());
}

// --- Path B: no template yet — generate a clearly-marked draft worksheet (A4) ---
async function buildDraftPdf({ policy, contact, certHolderName, certHolderAddress, projectDescription }) {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]); // A4
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const body = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0.08, 0.13, 0.22);
  const muted = rgb(0.42, 0.46, 0.53);

  let y = 790;
  const line = (label, value, gap = 22) => {
    page.drawText(safe(label).toUpperCase(), { x: 56, y, size: 7.5, font: bold, color: muted });
    const rows = wrap(value);
    rows.forEach((row, i) => page.drawText(row, { x: 56, y: y - 13 - i * 13, size: 11, font: body, color: ink }));
    y -= gap + 13 + (rows.length - 1) * 13;
  };

  page.drawText('EVIDENCE OF INSURANCE — DRAFT', { x: 56, y, size: 17, font: bold, color: ink });
  y -= 22;
  page.drawText('Internal worksheet for broker review. Not a document issued by an insurer.',
    { x: 56, y, size: 9, font: body, color: muted });
  y -= 34;
  page.drawLine({ start: { x: 56, y }, end: { x: 539, y }, thickness: 1, color: rgb(0.85, 0.83, 0.77) });
  y -= 30;

  line('Insured', contact.company_name || contact.full_name);
  line('Insured address', contact.address);
  line('Certificate holder', certHolderName);
  line('Holder address', certHolderAddress);
  line('Description of operations', projectDescription);
  line('Insurer', policy.carrier_name);
  line('Policy number', policy.policy_number);
  line('Class of insurance', classWords(policy.line_of_business));
  line('Start date / renewal date', `${ukDate(policy.effective_date)} to ${ukDate(policy.expiration_date)}`);
  line('Limit of indemnity (any one occurrence)', pounds(policy.each_occurrence_limit));
  line('Aggregate limit (if any)', pounds(policy.general_aggregate_limit));
  line('Prepared (UK time)', londonNow());

  page.drawText('A member of the broker\'s team must check every field against the policy before anything is issued.',
    { x: 56, y: 60, size: 8, font: body, color: muted });

  // Diagonal DRAFT stamp so this can never be mistaken for an issued document.
  page.drawText('DRAFT', {
    x: 120, y: 340, size: 110, font: bold,
    color: rgb(0.85, 0.3, 0.3), opacity: 0.14, rotate: { type: 'degrees', angle: 32 }
  });

  return Buffer.from(await pdfDoc.save());
}

// Saves the draft in the private bucket and returns where it is (a path, never a public link).
async function storeDraftCoi(buffer, coiRequestId) {
  const filePath = `coi-drafts/${coiRequestId}.pdf`;
  const { error } = await supabase.storage.from(DRAFT_BUCKET)
    .upload(filePath, buffer, { contentType: 'application/pdf', upsert: true });
  if (error) throw error;
  return filePath;
}

// A link to the draft that stops working after 10 minutes. Returns null if there is no draft.
async function draftLink(coiRequestId, seconds = 600) {
  try {
    const { data, error } = await supabase.storage.from(DRAFT_BUCKET).createSignedUrl(`coi-drafts/${coiRequestId}.pdf`, seconds);
    return error || !data ? null : data.signedUrl;
  } catch { return null; }
}

module.exports = { fillCoiPdf, storeDraftCoi, draftLink, classWords, ukDate, pounds, DRAFT_BUCKET };