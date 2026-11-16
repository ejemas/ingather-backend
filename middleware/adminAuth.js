// Sign-in checks for the admin dashboard. Separate from organiser sign-in (middleware/auth.js).
const pool = require('../config/database');
const { sha256, safeEqualHex } = require('../utils/adminCrypto');

const COOKIE_NAME = 'ig_admin';
const IDLE_LIMIT_MS = 30 * 60 * 1000; // signed out after 30 minutes without activity
const ABSOLUTE_LIMIT_MS = 12 * 60 * 60 * 1000; // and after 12 hours no matter what
const PASSWORD_STAGE_LIMIT_MS = 10 * 60 * 1000; // time allowed to type the code after the password
const TOUCH_EVERY_MS = 60 * 1000;

const ROLE_RANK = { viewer: 1, admin: 2, owner: 3 };

const isProduction = () => process.env.NODE_ENV === 'production';

const cookieOptions = (maxAgeMs) => {
  // The live site (ingather.app) and the API are on different sites, so the cookie
  // must be SameSite=None and Secure there. Locally both run on localhost, so Lax works.
  const sameSite = (process.env.ADMIN_COOKIE_SAMESITE || (isProduction() ? 'None' : 'Lax'));
  const secure = sameSite.toLowerCase() === 'none' || isProduction();
  const parts = [
    'Path=/api/admin',
    'HttpOnly',
    `SameSite=${sameSite}`,
    secure ? 'Secure' : null,
    maxAgeMs === 0 ? 'Max-Age=0' : `Max-Age=${Math.floor(maxAgeMs / 1000)}`
  ];
  return parts.filter(Boolean).join('; ');
};

const setSessionCookie = (res, token, maxAgeMs) => {
  res.append('Set-Cookie', `${COOKIE_NAME}=${token}; ${cookieOptions(maxAgeMs)}`);
};

const clearSessionCookie = (res) => {
  res.append('Set-Cookie', `${COOKIE_NAME}=; ${cookieOptions(0)}`);
};

const readCookie = (req, name) => {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return null;
};

const loadSession = async (req) => {
  const token = readCookie(req, COOKIE_NAME);
  if (!token || token.length > 200) return null;

  const result = await pool.query(
    `SELECT s.id, s.admin_id, s.stage, s.csrf_token, s.created_at, s.last_seen_at, s.expires_at,
            u.email, u.full_name, u.role, u.totp_enabled_at, u.disabled_at, u.locked_until
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.admin_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL`,
    [sha256(token)]
  );
  const session = result.rows[0];
  if (!session) return null;

  const now = Date.now();
  const expired = new Date(session.expires_at).getTime() <= now;
  const idle = session.stage === 'full' && now - new Date(session.last_seen_at).getTime() > IDLE_LIMIT_MS;
  if (expired || idle || session.disabled_at) {
    await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE id = $1', [session.id]);
    return { ended: true, reason: idle ? 'idle' : 'expired' };
  }
  return { token, ...session };
};

// The page must send back the CSRF token it was given at sign-in for anything that changes data.
const checkCsrf = (req, session) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  const sent = String(req.get('X-Admin-CSRF') || '');
  return safeEqualHex(sha256(sent), sha256(session.csrf_token));
};

const touchSession = async (session) => {
  if (Date.now() - new Date(session.last_seen_at).getTime() < TOUCH_EVERY_MS) return;
  await pool.query('UPDATE admin_sessions SET last_seen_at = NOW() WHERE id = $1', [session.id]);
};

const toAdmin = (session) => ({
  id: session.admin_id,
  email: session.email,
  name: session.full_name,
  role: session.role
});

// Signed in with password and code.
const requireAdmin = async (req, res, next) => {
  try {
    const session = await loadSession(req);
    if (!session || session.ended) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'signed_out', reason: session?.reason || 'none' });
    }
    if (session.stage !== 'full') {
      return res.status(401).json({ error: 'code_needed' });
    }
    if (!checkCsrf(req, session)) {
      return res.status(403).json({ error: 'Please refresh the page and try again.' });
    }
    await touchSession(session);
    req.adminSession = session;
    req.admin = toAdmin(session);
    return next();
  } catch (error) {
    console.error('Admin session check failed:', error.message);
    return res.status(500).json({ error: 'Could not check your sign-in. Please try again.' });
  }
};

// Password was right; waiting for the authenticator code (or first-time setup).
const requirePasswordStage = async (req, res, next) => {
  try {
    const session = await loadSession(req);
    if (!session || session.ended || session.stage !== 'password') {
      return res.status(401).json({ error: 'signed_out', reason: session?.reason || 'none' });
    }
    if (!checkCsrf(req, session)) {
      return res.status(403).json({ error: 'Please refresh the page and try again.' });
    }
    req.adminSession = session;
    req.admin = toAdmin(session);
    return next();
  } catch (error) {
    console.error('Admin session check failed:', error.message);
    return res.status(500).json({ error: 'Could not check your sign-in. Please try again.' });
  }
};

const requireRole = (minimum) => (req, res, next) => {
  if (!req.admin || (ROLE_RANK[req.admin.role] || 0) < ROLE_RANK[minimum]) {
    return res.status(403).json({ error: 'Your role cannot do this. Ask the owner.' });
  }
  return next();
};

// The "admin" role is for helpers: they only use the waitlist (people waiting), help and broadcasts.
// Every other section is locked for them, here on the server and on the page. Owners and viewers are unchanged.
const ROLE_SECTIONS = { admin: ['waitlist', 'help', 'broadcasts'] };
const canOpenSection = (role, section) => role === 'owner' || !ROLE_SECTIONS[role] || ROLE_SECTIONS[role].includes(section);
const requireSection = (section) => (req, res, next) => {
  if (!req.admin || !canOpenSection(req.admin.role, section)) {
    return res.status(403).json({ error: 'This page is locked for your role. Ask the owner if you need it.', locked: true });
  }
  return next();
};

module.exports = {
  COOKIE_NAME,
  IDLE_LIMIT_MS,
  ABSOLUTE_LIMIT_MS,
  PASSWORD_STAGE_LIMIT_MS,
  setSessionCookie,
  clearSessionCookie,
  readCookie,
  loadSession,
  requireAdmin,
  requirePasswordStage,
  requireRole,
  requireSection,
  canOpenSection,
  ROLE_SECTIONS
};
