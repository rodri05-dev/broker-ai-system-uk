const { cleanDate, cleanFleet } = require('./fleet');

// A score out of 100 and the reasons for it, so the broker sees WHY a lead scored what it did.
// Most good leads land between 70 and 90: only a complete, urgent, bigger lead gets close to 100.
function explainScore(data = {}) {
  let score = 0;
  const reasons = [];
  const add = (points, why) => { score += points; reasons.push(`${why} (+${points})`); };

  const lines = Array.isArray(data.linesOfBusiness) ? data.linesOfBusiness : (data.linesOfBusiness ? [data.linesOfBusiness] : []);
  const email = data.email || data.attendeeEmail;
  const name = data.fullName || data.attendeeName;
  const fleet = cleanFleet(data);

  if (name && (email || data.phone)) add(15, 'gave a name and a way to reach them');
  if (data.businessType) add(10, 'said what the business does');
  if (lines.length) add(10, 'said which cover they need');
  if (data.currentlyInsured === false) add(10, 'has no cover now');
  if (data.hasContractRequirement) add(15, 'a contract requires cover');

  const renewal = cleanDate(data.currentRenewalDate);
  if (renewal) {
    const days = Math.round((new Date(`${renewal}T00:00:00Z`) - Date.now()) / 86400000);
    if (days <= 90) add(15, days < 0 ? 'current insurance date has passed' : 'current insurance renews within 90 days');
  }

  const vehicles = fleet && fleet.vehicleCount;
  if (vehicles >= 5) add(15, `fleet of ${vehicles} vehicles`);
  else if (Number(data.employeeCount) >= 3) add(15, `${Number(data.employeeCount)} employees`);

  if (fleet && fleet.vehicleCount != null && fleet.vehicleTypes && fleet.claimsLast3Years != null) add(10, 'gave full fleet details');

  return { score: Math.min(score, 100), reasons };
}

const scoreLead = data => explainScore(data).score;

module.exports = { scoreLead, explainScore };