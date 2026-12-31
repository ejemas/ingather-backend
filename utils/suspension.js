// Suspended organisers (Jan 2027). While an organiser is suspended they can't sign in, their RSVP and
// ticket pages take nobody new, and their payouts are held. Guests keep their passes and tickets.
// The short list of suspended accounts is kept in memory for 30 seconds, so this adds almost no work.
const pool = require('../config/database');

const CACHE_MS = 30 * 1000;
const NOT_SET_UP_RETRY_MS = 60 * 1000;
let cache = { ids: new Set(), until: 0 };
let loading = null;

const load = async () => {
  try {
    const result = await pool.query('SELECT id FROM churches WHERE suspended_at IS NOT NULL');
    const ids = (result?.rows || []).map((row) => Number(row.id)).filter(Number.isInteger);
    cache = { ids: new Set(ids), until: Date.now() + CACHE_MS };
  } catch (error) {
    // Before the SQL has run there is no such column: nobody is suspended. On any other problem keep the
    // last known list, so a short database fault never locks anyone out or lets a suspended account back in.
    if (error?.code === '42703') cache = { ids: new Set(), until: Date.now() + NOT_SET_UP_RETRY_MS };
    else {
      console.error('Suspension check warning:', error.message);
      cache = { ids: cache.ids, until: Date.now() + 5000 };
    }
  }
  return cache.ids;
};

const suspendedIds = async () => {
  if (Date.now() < cache.until) return cache.ids;
  if (!loading) loading = load().finally(() => { loading = null; });
  return loading;
};

const isSuspended = async (churchId) => (await suspendedIds()).has(Number(churchId));

const clearSuspensionCache = () => { cache = { ids: cache.ids, until: 0 }; };

const SUSPENDED_ERROR = {
  error: 'This account is suspended. Email ingatherr@gmail.com if you think this is a mistake.',
  code: 'ACCOUNT_SUSPENDED'
};

module.exports = { suspendedIds, isSuspended, clearSuspensionCache, SUSPENDED_ERROR };
