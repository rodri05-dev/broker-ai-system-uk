// "Only one run at a time" for jobs that must not overlap (refreshing the Microsoft sign-in, reading the inbox).
// It uses the job_locks table. Taking the lock is ONE database statement, so two runs can never both win.
const { supabase } = require('./db');

// Runs fn() if nobody else holds the lock `name`. Returns { skipped: true } when someone does.
// The lock frees itself after ttlSeconds even if a run crashes.
async function withJob(name, ttlSeconds, fn) {
  const now = new Date();
  const until = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  let acquired = false;
  const first = await supabase.from('job_locks').insert({ name, locked_until: until });
  if (!first.error) {
    acquired = true;                                           // the first run ever for this job
  } else {
    // The row exists: take it only if the old lock has run out.
    const taken = await supabase.from('job_locks').update({ locked_until: until })
      .eq('name', name).lte('locked_until', now.toISOString()).select('name');
    if (taken.error) throw new Error(`job lock failed: ${taken.error.message}`);
    acquired = Boolean(taken.data && taken.data.length);
  }
  if (!acquired) return { skipped: true };

  try {
    return await fn();
  } finally {
    // Let the next run start straight away.
    await supabase.from('job_locks').update({ locked_until: new Date().toISOString() }).eq('name', name)
      .then(() => {}, () => {});
  }
}

module.exports = { withJob };