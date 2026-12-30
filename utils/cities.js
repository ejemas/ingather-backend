// Cities (Nov 2026): one HQ account with city accounts under it.
//
// A city is a normal Ingather account (a row in churches) with parent_church_id set to its HQ.
// Its RSVP pages, events, check-in and QR email allowance work exactly like any other account.
// Its public name is "HQ name · City", stored as its own church_name, so every public page,
// email, pass and scanner shows it without any change to those pages.
//
// When HQ opens a city's dashboard, the server gives HQ a "city pass": a sign-in token for that
// city that also names the HQ. It only works for events, RSVP pages and check-in (never Settings,
// password, Help, notifications or Cities), it stops working as soon as the city leaves HQ, and
// every change made with it is written to city_activity.
const crypto = require('crypto');
const pool = require('../config/database');
const { isTokenStillValid } = require('./sessionGuard');

const CITY_NAME_MAX = 60;
const MAX_CITIES = 50;
const INVITE_DAYS = 14;
const NAME_SEPARATOR = ' · ';
const NO_LEAD_EMAIL_DOMAIN = 'cities.ingather.invalid';
const CITY_TIMEZONE = 'Africa/Lagos';

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// "  warri   " -> "warri"; no control characters, at most CITY_NAME_MAX characters.
const cleanCityName = (value) => Array.from(String(value ?? ''))
  .map((ch) => { const code = ch.charCodeAt(0); return code < 32 || code === 127 ? ' ' : ch; })
  .join('')
  .replace(/\s+/g, ' ')
  .trim();

const validateCityName = (value) => {
  const name = cleanCityName(value);
  if (name.length < 2) throw httpError(400, 'Give the city a name, for example Warri.');
  if (name.length > CITY_NAME_MAX) throw httpError(400, `City names can be up to ${CITY_NAME_MAX} characters.`);
  return name;
};

// The name guests see: "Tribe by 360 · Warri".
const cityPublicName = (hqName, cityName) => `${String(hqName || '').trim()}${NAME_SEPARATOR}${cleanCityName(cityName)}`.slice(0, 255);

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const isValidEmail = (email) => {
  const value = normalizeEmail(email);
  return value.length > 3 && value.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.indexOf('@') === value.lastIndexOf('@');
};

// A city with no lead keeps a placeholder address nobody can receive mail at or sign in with.
const noLeadEmail = (cityId) => `no-lead+${cityId}-${crypto.randomBytes(4).toString('hex')}@${NO_LEAD_EMAIL_DOMAIN}`;
const isNoLeadEmail = (email) => normalizeEmail(email).endsWith(`@${NO_LEAD_EMAIL_DOMAIN}`);

const newInviteToken = () => crypto.randomBytes(32).toString('base64url');
const hashInviteToken = (token) => crypto.createHash('sha256').update(String(token || '')).digest('hex');
const inviteExpiry = () => new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000);

// A password nobody knows, for a city account until its lead sets their own.
const unusablePassword = () => crypto.randomBytes(32).toString('hex');

// Today's date in Lagos, e.g. "2026-11-30".
const todayInLagos = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: CITY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${lookup.year}-${lookup.month}-${lookup.day}`;
};

const isMissingSchema = (error) => error && (error.code === '42703' || error.code === '42P01');

/* ---------------- City pass (HQ managing a city) ---------------- */

// What a city pass may be used for. Everything else is refused.
const isCityPassAllowed = (method, baseUrl, path) => {
  const verb = String(method || '').toUpperCase();
  if (baseUrl === '/api/programs' || baseUrl === '/api/pre-events') return true;
  if (baseUrl === '/api/scan') return verb === 'GET';
  if (baseUrl === '/api/auth') return verb === 'GET' && path === '/me';
  return false;
};

// A short description of a change HQ made in a city, for the activity list.
const describeCityAction = (method, baseUrl, path) => {
  const verb = String(method || '').toUpperCase();
  const p = String(path || '');
  if (baseUrl === '/api/programs') {
    if (verb === 'POST' && (p === '/' || p === '')) return 'Created an event';
    if (/\/rsvp-qr-checkin$/.test(p)) return 'Checked in a guest';
    if (/\/stop$/.test(p)) return 'Ended an event';
    if (verb === 'DELETE' && /^\/\d+$/.test(p)) return 'Deleted an event';
    if (verb === 'PUT' && /^\/\d+$/.test(p)) return 'Edited an event';
    if (/\/attendees/.test(p)) return 'Changed a check-in';
    if (/\/sponsors?/.test(p)) return 'Changed sponsors';
    return 'Changed an event';
  }
  if (baseUrl === '/api/pre-events') {
    if (verb === 'POST' && (p === '/' || p === '')) return 'Created an RSVP page';
    if (verb === 'DELETE' && /^\/\d+$/.test(p)) return 'Deleted an RSVP page';
    if (verb === 'PUT' && /^\/\d+$/.test(p)) return 'Edited an RSVP page';
    if (/\/rsvps\/import$/.test(p)) return 'Uploaded guests';
    if (/\/rsvps\/manual$/.test(p)) return 'Added a guest';
    if (/\/resend-qr$/.test(p)) return 'Sent a QR pass';
    if (/\/send-imported-qr-batch$/.test(p)) return 'Sent QR passes';
    if (/ticket-tier/.test(p)) return 'Changed ticket types';
    if (/\/flyer$/.test(p)) return 'Changed the attending flyer';
    return 'Changed an RSVP page';
  }
  return 'Made a change';
};

// The title of the event or RSVP page a change was made to, when the path names one.
const lookupTitle = async (cityId, baseUrl, path) => {
  const match = /^\/(\d+)(?:\/|$)/.exec(String(path || ''));
  if (!match) return '';
  const table = baseUrl === '/api/programs' ? 'programs' : baseUrl === '/api/pre-events' ? 'pre_events' : null;
  if (!table) return '';
  try {
    const result = await pool.query(`SELECT title FROM ${table} WHERE id = $1 AND church_id = $2`, [Number(match[1]), cityId]);
    return result.rows[0]?.title ? String(result.rows[0].title).slice(0, 80) : '';
  } catch (error) {
    return '';
  }
};

const logCityActivity = async ({ hqId, cityId, action, db = pool }) => {
  try {
    await db.query(
      'INSERT INTO city_activity (hq_church_id, city_church_id, action) VALUES ($1, $2, $3)',
      [hqId, cityId, String(action).slice(0, 160)]
    );
  } catch (error) {
    if (!isMissingSchema(error)) console.error('City activity log warning:', error.message);
  }
};

// Checked on every request made with a city pass. Fails closed: if anything is unclear, no access.
const verifyCityPass = async (decoded, req) => {
  const cityId = Number(decoded.churchId);
  const hqId = Number(decoded.hqChurchId);
  if (!Number.isInteger(cityId) || !Number.isInteger(hqId) || cityId === hqId) {
    return { status: 401, body: { error: 'Token is not valid' } };
  }
  if (!isCityPassAllowed(req.method, req.baseUrl, req.path)) {
    return { status: 403, body: { error: 'Go back to your HQ dashboard to do this.', code: 'CITY_PASS_NOT_ALLOWED' } };
  }
  // The pass belongs to HQ's sign-in: if HQ's password changed after it was issued, it ends too.
  if (!(await isTokenStillValid({ churchId: hqId, iat: decoded.iat }))) {
    return { status: 401, body: { error: 'Your password was changed, so you were signed out. Please log in again.', code: 'SESSION_ENDED' } };
  }
  try {
    const result = await pool.query('SELECT 1 FROM churches WHERE id = $1 AND parent_church_id = $2', [cityId, hqId]);
    if (result.rows.length === 0) {
      return { status: 403, body: { error: 'This city is no longer part of your HQ.', code: 'CITY_ACCESS_ENDED' } };
    }
  } catch (error) {
    if (!isMissingSchema(error)) console.error('City pass check error:', error.message);
    return { status: 403, body: { error: 'This city is no longer part of your HQ.', code: 'CITY_ACCESS_ENDED' } };
  }
  return null;
};

// Records each change HQ makes in a city once the response has gone out (never delays it).
const recordCityPassChanges = (req, res, hqId, cityId) => {
  if (String(req.method).toUpperCase() === 'GET') return;
  const baseUrl = req.baseUrl;
  const path = req.path;
  const method = req.method;
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    (async () => {
      const title = await lookupTitle(cityId, baseUrl, path);
      const action = describeCityAction(method, baseUrl, path) + (title ? `: ${title}` : '');
      await logCityActivity({ hqId, cityId, action });
    })().catch(() => {});
  });
};

// Locked names for a city account (it keeps HQ's name), or null for any other account.
const getCityLock = async (churchId, db = pool) => {
  try {
    const result = await db.query(
      'SELECT church_name, branch_name FROM churches WHERE id = $1 AND parent_church_id IS NOT NULL',
      [churchId]
    );
    return result.rows[0] || null;
  } catch (error) {
    if (!isMissingSchema(error)) console.error('City name lock check warning:', error.message);
    return null;
  }
};

// After HQ renames itself, its cities' public names follow.
const renameCitiesForHq = async (hqId, hqName, db = pool) => {
  try {
    await db.query(
      `UPDATE churches
          SET church_name = LEFT($1 || $3 || city_name, 255), updated_at = CURRENT_TIMESTAMP
        WHERE parent_church_id = $2 AND city_name IS NOT NULL`,
      [String(hqName || '').trim(), hqId, NAME_SEPARATOR]
    );
  } catch (error) {
    if (!isMissingSchema(error)) console.error('City rename warning:', error.message);
  }
};

module.exports = {
  CITY_NAME_MAX,
  MAX_CITIES,
  INVITE_DAYS,
  NAME_SEPARATOR,
  CITY_TIMEZONE,
  httpError,
  cleanCityName,
  validateCityName,
  cityPublicName,
  normalizeEmail,
  isValidEmail,
  noLeadEmail,
  isNoLeadEmail,
  newInviteToken,
  hashInviteToken,
  inviteExpiry,
  unusablePassword,
  todayInLagos,
  isMissingSchema,
  isCityPassAllowed,
  describeCityAction,
  logCityActivity,
  verifyCityPass,
  recordCityPassChanges,
  getCityLock,
  renameCitiesForHq
};
