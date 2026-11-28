// One shared Supabase connection for the newer files (usage log, alerts).
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// Returns the rows, or throws with Supabase's own message.
function must(result) {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

// Reads every page of a query (Supabase returns at most 1000 rows at a time).
// Pass a function that BUILDS the query, for example: () => supabase.from('t').select('*').order('id')
async function fetchAll(makeQuery, pageSize = 1000) {
  const all = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    all.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return all;
}

module.exports = { supabase, must, fetchAll };