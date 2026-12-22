// Fleet and renewal details: cleaning what visitors type, and putting it into words for emails.
const VEHICLE_TYPES = ['Cars', 'Vans', 'Rigid lorries', 'Articulated lorries', 'Trailers', 'Plant and other'];

// First whole number in what was typed ("about 12 vans" gives 12), or null.
function num(v, max) {
  if (v === null || v === undefined || v === '' || /^\s*-/.test(String(v))) return null;   // empty or negative
  const m = String(v).match(/\d[\d,]*/);
  const n = m ? Number(m[0].replace(/,/g, '')) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n) : null;
}
const text = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;
const yesNo = v => (v === true || /^(yes|true)$/i.test(String(v)) ? true : v === false || /^(no|false)$/i.test(String(v)) ? false : null);

// "2026-12-31" if it is a real date, not more than a year ago and not more than 3 years ahead. Otherwise null.
function cleanDate(v) {
  const m = String(v ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  const years = (d - Date.now()) / 31557600000;
  return years > -1 && years < 3 ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// Keeps only sensible values. Returns null when nothing usable was given.
function cleanFleet(f) {
  if (!f || typeof f !== 'object') return null;
  const types = (Array.isArray(f.vehicleTypes) ? f.vehicleTypes : String(f.vehicleTypes || '').split(/[,;]/))
    .map(t => String(t).trim()).filter(Boolean).slice(0, 8)
    .map(t => VEHICLE_TYPES.find(v => v.toLowerCase() === t.toLowerCase()) || text(t, 40)).filter(Boolean);
  const claims = /^\s*(none|no|nil|zero)\b/i.test(String(f.claimsLast3Years ?? '')) ? 0 : num(f.claimsLast3Years, 200);
  const out = {
    vehicleCount: num(f.vehicleCount, 5000),
    vehicleTypes: types.length ? types : null,
    goodsInTransit: yesNo(f.goodsInTransit),
    goodsCarried: text(f.goodsCarried, 120),
    claimsLast3Years: claims,
    employees: num(f.employeeCount, 100000),
    turnover: text(f.annualTurnover, 40)
  };
  const kept = Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null));
  return Object.keys(kept).length ? kept : null;
}

const ukDate = iso => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
  .format(new Date(`${iso}T00:00:00Z`));

// The lines used in emails and in HubSpot.
function fleetLines(f, renewal) {
  const out = [];
  if (renewal) out.push(`Current insurance renews: ${ukDate(renewal)}`);
  if (f) {
    if (f.vehicleCount != null) out.push(`Vehicles: ${f.vehicleCount}`);
    if (f.vehicleTypes) out.push(`Vehicle types: ${f.vehicleTypes.join(', ')}`);
    if (f.goodsInTransit != null) out.push(`Goods in transit: ${f.goodsInTransit ? 'Yes' : 'No'}${f.goodsCarried ? ` (${f.goodsCarried})` : ''}`);
    else if (f.goodsCarried) out.push(`Goods carried: ${f.goodsCarried}`);
    if (f.claimsLast3Years != null) out.push(`Claims in the last 3 years: ${f.claimsLast3Years}`);
    if (f.turnover) out.push(`Yearly turnover: ${f.turnover}`);
  }
  return out;
}

// What the chat assistant collected (flat names) as clean fleet details.
const fleetFromChat = data => cleanFleet(data || {});

module.exports = { cleanFleet, cleanDate, fleetLines, fleetFromChat, ukDate, VEHICLE_TYPES };