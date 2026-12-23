// Run before every push:  node scripts/check-all.js
// It does not send email or touch the database.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { builtinModules } = require('module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'web-intake');
const rel = f => path.relative(ROOT, f).split(path.sep).join('/');
const problems = [], warnings = [];

const walk = dir => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  if (['node_modules', '.vercel', '.git'].includes(e.name)) return [];
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walk(p) : [p];
});

function syntax(code, label, out = problems) {
  try { new vm.Script(`(async function(exports,require,module,__filename,__dirname){${code.replace(/^#!.*/, '')}\n})`); }
  catch (e) { out.push(`${label}: code error: ${e.message}`); }
}

const everything = [...walk(WEB), ...walk(path.join(ROOT, 'scripts'))];
const files = everything.filter(f => /\.(js|json|html)$/.test(f));
for (const f of everything) {
  if (!path.extname(f) && /^web-intake\/(lib|api)\//.test(rel(f))) problems.push(`${rel(f)}: this file has no ".js" ending. Rename it (for example gmail must be gmail.js)`);
}
let deps = {};
try { deps = JSON.parse(fs.readFileSync(path.join(WEB, 'package.json'), 'utf8')).dependencies || {}; }
catch { problems.push('web-intake/package.json is missing or broken'); }

// Old test tools in the scripts folders never go live, so their problems are warnings only.
const localOnly = f => /^(web-intake\/)?scripts\//.test(rel(f));

for (const f of files) {
  const bad = localOnly(f) ? warnings : problems;
  const text = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  if (f.endsWith('.json')) {
    try { JSON.parse(text); } catch (e) { bad.push(`${rel(f)}: broken JSON: ${e.message}`); }
  } else if (f.endsWith('.html')) {
    for (const m of text.matchAll(/<script(?![^>]*(?:src=|type=["'](?:module|application\/)))[^>]*>([\s\S]*?)<\/script>/gi)) syntax(m[1], rel(f), bad);
  } else {
    syntax(text, rel(f), bad);
    const code = f === __filename ? '' : text.replace(/^\s*\/\/.*$/gm, '');   // this file lists require() text as edits
    for (const m of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const name = m[1];
      if (name.includes('${')) continue;   // text inside a template, not a real require
      if (name.startsWith('.')) {
        const t = path.resolve(path.dirname(f), name);
        if (![t, `${t}.js`, `${t}.json`, path.join(t, 'index.js')].some(p => fs.existsSync(p) && fs.statSync(p).isFile())) bad.push(`${rel(f)}: needs a missing file: ${name}`);
      } else if (f.startsWith(WEB + path.sep) && !localOnly(f) && !name.startsWith('node:')) {
        const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
        if (!builtinModules.includes(pkg) && !deps[pkg]) warnings.push(`${rel(f)}: "${pkg}" is not in web-intake/package.json`);
      }
    }
  }
}

// The edits we agreed. Each line: file, text that must be in it.
const EDITS = [
  ['web-intake/lib/agent.js', "require('./urgent')"],
  ['web-intake/lib/agent.js', 'await handleUrgent('],
  ['web-intake/lib/agent.js', 'alerted: urgent.sent'],
  ['web-intake/lib/groq.js', 'urgent: typeof parsed.urgent'],
  ['web-intake/lib/prompt.js', '"urgent": ""'],
  ['web-intake/lib/prompt.js', 'Set "urgent" to "accident"'],
  ['web-intake/api/coi/approve.js', 'coi_auth'],
  ['web-intake/lib/coi.js', 'private-drafts'],
  ['web-intake/lib/actions.js', 'saved privately; the review page'],
  ['web-intake/lib/actions.js', 'requested_by_email: data.email'],
  ['web-intake/lib/fleet.js', 'cleanFleet'],
  ['web-intake/lib/qualify.js', 'explainScore'],
  ['web-intake/lib/create-lead.js', 'cleanFleet'],
  ['web-intake/lib/hubspot.js', 'enquiry_details'],
  ['web-intake/index.html', 'id="fleetBox"'],
  ['web-intake/index.html', 'your request was not sent'],
  ['web-intake/lib/prompt.js', 'vehicleCount'],
  ['web-intake/lib/prompt.js', 'claimsLast3Years'],
  ['web-intake/lib/prompt.js', 'currentRenewalDate'],
  ['web-intake/lib/actions.js', 'explainScore'],
  ['web-intake/lib/actions.js', 'fleetLines(fleet, renewal)'],
  ['web-intake/lib/mail/index.js', 'replyTo: reply'],
  ['web-intake/lib/gmail.js', 'cc, replyTo, subject'],
  ['web-intake/lib/create-lead.js', 'replyTo: email'],
  ['web-intake/lib/urgent.js', 'replyTo: d.email'],
  ['web-intake/lib/actions.js', 'replyTo: contact?.email'],
  ['web-intake/widget.js', 'AI_PRIVACY_URL'],
  ['web-intake/voice-widget.js', 'AI_PRIVACY_URL'],
  ['web-intake/privacy.html', 'within 30 days'],
  ['web-intake/terms.html', 'call 999'],
  ['web-intake/lib/summary.js', 'morningSummary'],
  ['web-intake/api/cron/renewal-check.js', "require('../../lib/summary')"],
  ['web-intake/api/cron/renewal-check.js', 'await morningSummary('],
  ['web-intake/vercel.json', '"0 7 * * *"'],
  ['web-intake/dashboard.html', 'urgentCard'],
  ['web-intake/api/dashboard-data.js', 'urgent_alert'],
  ['web-intake/index.html', 'id="turnover"'],
  ['web-intake/lib/prompt.js', 'annualTurnover'],
  ['web-intake/lib/create-lead.js', 'annualTurnover'],
  ['web-intake/lib/fleet.js', 'turnover'],
  ['web-intake/lib/agent.js', 'async function otherPerson('],
  ['web-intake/lib/agent.js', '!(await otherPerson('],
  ['web-intake/lib/agent.js', 'Nothing is sent until someone has checked it.'],
  ['web-intake/lib/actions.js', 'Asked by:'],
  ['web-intake/widget.js', 'sessionStorage'],
  ['web-intake/voice-widget.js', 'sessionStorage'],
  ['web-intake/lib/leadflow.js', 'async function handleLead('],
  ['web-intake/lib/agent.js', "require('./leadflow').handleLead("],
  ['web-intake/lib/agent.js', "parsed.intent !== 'new_business'"],
  ['web-intake/lib/agent.js', '{}), ...lead']
];
// Old text that must be gone.
const FORBIDDEN = [
  ['web-intake/lib/coi.js', 'getPublicUrl'],
  ['web-intake/lib/actions.js', 'Draft PDF: ${pdfUrl}'],
  ['web-intake/lib/actions.js', 'const pdfUrl = await storeDraftCoi'],
  ['web-intake/lib/actions.js', 'scoreLead'],
  ['web-intake/widget.js', 'certificate of insurance'],
  ['web-intake/voice-widget.js', 'a certificate of insurance'],
  ['web-intake/dashboard.html', 'free allowance'],
  ['web-intake/widget.js', 'localStorage'],
  ['web-intake/voice-widget.js', 'localStorage']
];
for (const [file, text] of EDITS) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) problems.push(`${file}: file not found`);
  else if (!fs.readFileSync(p, 'utf8').includes(text)) problems.push(`${file}: edit missing: ${text}`);
}

for (const [file, text] of FORBIDDEN) {
  const p = path.join(ROOT, file);
  if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes(text)) problems.push(`${file}: old text is still there: ${text}`);
}

function testFleet() {
  const fleetFile = path.join(WEB, 'lib', 'fleet.js'), qualFile = path.join(WEB, 'lib', 'qualify.js');
  if (!fs.existsSync(fleetFile) || !fs.existsSync(qualFile)) return;
  const { cleanFleet, cleanDate } = require(fleetFile);
  const { explainScore } = require(qualFile);
  const f = cleanFleet({ vehicleCount: '12', vehicleTypes: ['vans'], claimsLast3Years: 'none' });
  if (!f || f.vehicleCount !== 12 || f.claimsLast3Years !== 0 || f.vehicleTypes[0] !== 'Vans') problems.push('fleet test: fleet details are not cleaned correctly');
  if (cleanFleet({ vehicleCount: -5 }) !== null || cleanDate('2027-02-30') !== null) problems.push('fleet test: bad values must be dropped');
  const s = explainScore({ fullName: 'A', email: 'a@b.c', businessType: 'x', linesOfBusiness: ['Cyber'], currentlyInsured: false, hasContractRequirement: true, employeeCount: 9, vehicleCount: 9, vehicleTypes: ['Vans'], claimsLast3Years: 0 });
  if (s.score > 100 || s.score < 80 || s.reasons.length < 5) problems.push('score test: the score or its reasons look wrong');
}

// A live page must never show a placeholder such as [DATE] or [BROKER NAME].
for (const f of files.filter(x => x.endsWith('.html') && x.startsWith(WEB + path.sep))) {
  const hole = fs.readFileSync(f, 'utf8').match(/\[(DATE|BROKER|AGENCY)[^\]]*\]/);
  if (hole) problems.push(`${rel(f)}: placeholder still on the page: ${hole[0]}`);
}

async function testUrgent() {
  const file = path.join(WEB, 'lib', 'urgent.js');
  if (!fs.existsSync(file)) return problems.push('web-intake/lib/urgent.js: file not found');
  const { handleUrgent, detect } = require(file);
  const cases = [
    ["I'm Jane. One of our lorries has just had an accident and I'm not happy.", 'accident,complaint'],
    ['Our van has been stolen', 'accident'],
    ['Can I speak to a person please', 'human'],
    ['Do you cover theft?', ''],
    ['If one of our vans is stolen, are we covered?', ''],
    ['We are not happy with our current broker and want a quote', ''],
    ['We had no claims and no complaints', '']
  ];
  for (const [text, want] of cases) {
    const got = detect(text, '', 'general').join(',');
    if (got !== want) problems.push(`urgent test "${text}": expected "${want}", got "${got}"`);
  }
  const fail = await handleUrgent({ userText: 'Our van has crashed', parsed: {} },
    { send: async () => { throw new Error('test'); }, log: async () => {} });
  if (!/could not reach/.test(fail.reply || '')) problems.push('urgent test: a failed email must not promise anything');
}

(async () => {
  const realError = console.error;
  console.error = () => {};
  try { testFleet(); } catch (e) { problems.push(`fleet test crashed: ${e.message}`); }
  try { await testUrgent(); } catch (e) { problems.push(`urgent test crashed: ${e.message}`); }
  console.error = realError;
  console.log(`Files checked (${files.length}):\n  ${files.map(rel).join('\n  ')}`);
  warnings.forEach(w => console.log(`WARNING  ${w}`));
  problems.forEach(p => console.log(`PROBLEM  ${p}`));
  console.log(problems.length ? `\nFAILED: ${problems.length} problem(s). Do not push.` : '\nALL GOOD. You can push.');
  process.exit(problems.length ? 1 : 0);
})();