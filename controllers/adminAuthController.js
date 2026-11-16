// Admin dashboard sign-in: password, then a code from an authenticator app.
// Separate from organiser sign-in. Nothing here reads or changes organiser accounts.
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const pool = require('../config/database');
const {
  generateTotpSecret,
  verifyTotp,
  otpauthUrl,
  formatSecretForPeople,
  encryptSecret,
  decryptSecret,
  sha256,
  randomToken,
  generateBackupCode,
  hashBackupCode,
  generateEmailCode
} = require('../utils/adminCrypto');
const {
  ABSOLUTE_LIMIT_MS,
  PASSWORD_STAGE_LIMIT_MS,
  setSessionCookie,
  clearSessionCookie,
  loadSession
} = require('../middleware/adminAuth');
const { logAdminActivity } = require('../utils/adminActivity');
const { sendAdminEmailCode, alertAccountPaused, alertNewDevice } = require('../utils/adminEmails');

const MAX_TRIES = 5;
const LOCK_MINUTES = 15;
const BACKUP_CODE_COUNT = 8;
const EMAIL_CODE_MINUTES = 10;

// Compared against when the email is unknown, so a wrong email takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('ingather-admin-dummy-password', 10);

const WRONG_DETAILS = 'That email and password do not match. Check them and try again.';
const LOCKED = 'Too many wrong tries. This account is paused for 15 minutes, and the owner has been told.';

// Wrong tries for emails that are not on the team, so the answer looks the same either way.
const unknownEmailTries = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of unknownEmailTries.entries()) {
    if (value.resetAt <= now) unknownEmailTries.delete(key);
  }
}, 5 * 60 * 1000).unref();

const normaliseEmail = (value) => String(value || '').trim().toLowerCase().slice(0, 255);

const adminView = (row) => ({
  id: row.admin_id ?? row.id,
  email: row.email,
  name: row.full_name,
  role: row.role
});

const createSession = async ({ adminId, stage, req }) => {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const lifetime = stage === 'full' ? ABSOLUTE_LIMIT_MS : PASSWORD_STAGE_LIMIT_MS;
  await pool.query(
    `INSERT INTO admin_sessions (admin_id, token_hash, csrf_token, stage, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + ($7 || ' milliseconds')::interval)`,
    [adminId, sha256(token), csrf, stage, String(req.ip || '').slice(0, 80), String(req.get('user-agent') || '').slice(0, 300), String(lifetime)]
  );
  return { token, csrf, lifetime };
};

const registerFailure = async ({ req, admin, action }) => {
  const result = await pool.query(
    `UPDATE admin_users
        SET failed_attempts = failed_attempts + 1,
            locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() + ($3 || ' minutes')::interval ELSE locked_until END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING failed_attempts, locked_until`,
    [admin.id, MAX_TRIES, String(LOCK_MINUTES)]
  );
  const row = result.rows[0];
  await logAdminActivity({ req, admin, kind: 'failed', action, detail: `Wrong try ${Math.min(row?.failed_attempts || 1, MAX_TRIES)} of ${MAX_TRIES}` });

  const lockedNow = row && row.failed_attempts >= MAX_TRIES;
  if (lockedNow) {
    await pool.query('UPDATE admin_users SET failed_attempts = 0 WHERE id = $1', [admin.id]);
    await pool.query(`UPDATE admin_sessions SET revoked_at = NOW() WHERE admin_id = $1 AND stage = 'password' AND revoked_at IS NULL`, [admin.id]);
    await logAdminActivity({ req, admin, kind: 'failed', action: 'Account paused', detail: `Paused for ${LOCK_MINUTES} minutes after ${MAX_TRIES} wrong tries` });
    alertAccountPaused({ email: admin.email, name: admin.name });
  }
  return lockedNow;
};

const isLocked = (row) => row?.locked_until && new Date(row.locked_until).getTime() > Date.now();

// Moves a password-stage session to fully signed in, with a fresh cookie.
const finishSignIn = async ({ req, res, session, method }) => {
  const admin = adminView(session);
  const seenBefore = await pool.query(
    `SELECT 1 FROM admin_sessions WHERE admin_id = $1 AND stage = 'full' AND user_agent = $2 LIMIT 1`,
    [admin.id, String(req.get('user-agent') || '').slice(0, 300)]
  );
  const firstEver = await pool.query(`SELECT last_sign_in_at FROM admin_users WHERE id = $1`, [admin.id]);

  await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE id = $1', [session.id]);
  const fresh = await createSession({ adminId: admin.id, stage: 'full', req });
  await pool.query(
    `UPDATE admin_users
        SET failed_attempts = 0, locked_until = NULL, last_sign_in_at = NOW(),
            email_code_hash = NULL, email_code_expires_at = NULL, updated_at = NOW()
      WHERE id = $1`,
    [admin.id]
  );
  setSessionCookie(res, fresh.token, fresh.lifetime);
  await logAdminActivity({ req, admin, kind: 'signin', action: 'Signed in', detail: `With ${method}` });

  if (!seenBefore.rows.length && firstEver.rows[0]?.last_sign_in_at) {
    alertNewDevice({ email: admin.email, name: admin.name, userAgent: req.get('user-agent'), ip: req.ip });
  }
  return { admin, csrf: fresh.csrf };
};

// GET /api/admin/auth/status: where the page should go next. Never returns an error for "signed out".
const getStatus = async (req, res) => {
  try {
    const session = await loadSession(req);
    if (!session || session.ended) {
      if (session?.ended) clearSessionCookie(res);
      return res.json({ stage: 'none', reason: session?.reason || null });
    }
    if (session.stage === 'full') {
      return res.json({ stage: 'full', admin: adminView(session), csrf: session.csrf_token });
    }
    return res.json({
      stage: 'password',
      next: session.totp_enabled_at ? 'code' : 'setup',
      csrf: session.csrf_token,
      email: session.email
    });
  } catch (error) {
    console.error('Admin status failed:', error.message);
    return res.status(500).json({ error: 'Could not check your sign-in. Please try again.' });
  }
};

// POST /api/admin/auth/login
const login = async (req, res) => {
  const email = normaliseEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (!email || !password) {
    return res.status(400).json({ error: 'Type your work email and password.' });
  }

  try {
    const result = await pool.query(
      `SELECT id, email, full_name, role, password_hash, totp_enabled_at, locked_until, disabled_at
         FROM admin_users WHERE LOWER(email) = $1`,
      [email]
    );
    const row = result.rows[0];

    if (!row || row.disabled_at) {
      await bcrypt.compare(password, DUMMY_HASH);
      const now = Date.now();
      const entry = unknownEmailTries.get(email);
      const fresh = !entry || entry.resetAt <= now ? { count: 0, resetAt: now + LOCK_MINUTES * 60 * 1000 } : entry;
      fresh.count += 1;
      unknownEmailTries.set(email, fresh);
      await logAdminActivity({ req, admin: { email }, kind: 'failed', action: 'Sign-in with unknown email' });
      if (fresh.count >= MAX_TRIES) return res.status(423).json({ error: LOCKED, locked: true });
      return res.status(401).json({ error: WRONG_DETAILS });
    }

    if (isLocked(row)) {
      await bcrypt.compare(password, DUMMY_HASH);
      return res.status(423).json({ error: LOCKED, locked: true });
    }

    const admin = adminView(row);
    const matches = await bcrypt.compare(password, row.password_hash);
    if (!matches) {
      const lockedNow = await registerFailure({ req, admin, action: 'Wrong password' });
      if (lockedNow) return res.status(423).json({ error: LOCKED, locked: true });
      return res.status(401).json({ error: WRONG_DETAILS });
    }

    // Any earlier half-finished sign-ins for this person end here.
    await pool.query(`UPDATE admin_sessions SET revoked_at = NOW() WHERE admin_id = $1 AND stage = 'password' AND revoked_at IS NULL`, [row.id]);
    const session = await createSession({ adminId: row.id, stage: 'password', req });
    setSessionCookie(res, session.token, session.lifetime);
    return res.json({ next: row.totp_enabled_at ? 'code' : 'setup', csrf: session.csrf });
  } catch (error) {
    console.error('Admin login failed:', error.message);
    return res.status(500).json({ error: 'Could not sign you in. Please try again.' });
  }
};

// GET /api/admin/auth/setup: the QR code and key for the authenticator app (first sign-in only).
const getSetup = async (req, res) => {
  try {
    const session = req.adminSession;
    if (session.totp_enabled_at) {
      return res.status(409).json({ error: 'Two-step sign-in is already on. Enter your code instead.' });
    }
    const current = await pool.query('SELECT totp_secret_enc FROM admin_users WHERE id = $1', [session.admin_id]);
    let secret = null;
    try {
      secret = decryptSecret(current.rows[0]?.totp_secret_enc);
    } catch (error) {
      secret = null;
    }
    if (!secret) {
      secret = generateTotpSecret();
      await pool.query('UPDATE admin_users SET totp_secret_enc = $2, updated_at = NOW() WHERE id = $1', [session.admin_id, encryptSecret(secret)]);
    }
    const url = otpauthUrl({ secret, email: session.email });
    const qr = await QRCode.toDataURL(url, { margin: 0, width: 224, color: { dark: '#111111', light: '#FFFFFF' } });
    return res.json({ qr, key: formatSecretForPeople(secret), email: session.email });
  } catch (error) {
    console.error('Admin setup failed:', error.message);
    return res.status(500).json({ error: 'Could not make your setup code. Please try again.' });
  }
};

const makeBackupCodes = async (adminId) => {
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, generateBackupCode);
  await pool.query('DELETE FROM admin_backup_codes WHERE admin_id = $1', [adminId]);
  for (const code of codes) {
    await pool.query('INSERT INTO admin_backup_codes (admin_id, code_hash) VALUES ($1, $2)', [adminId, hashBackupCode(code)]);
  }
  return codes;
};

// POST /api/admin/auth/setup { code }: turns on two-step sign-in and returns the 8 backup codes once.
const confirmSetup = async (req, res) => {
  const session = req.adminSession;
  const admin = adminView(session);
  try {
    if (session.totp_enabled_at) {
      return res.status(409).json({ error: 'Two-step sign-in is already on.' });
    }
    const row = await pool.query('SELECT totp_secret_enc, locked_until FROM admin_users WHERE id = $1', [admin.id]);
    if (isLocked(row.rows[0])) return res.status(423).json({ error: LOCKED, locked: true });
    const secret = decryptSecret(row.rows[0]?.totp_secret_enc);
    if (!secret || !verifyTotp(secret, req.body?.code)) {
      const lockedNow = await registerFailure({ req, admin, action: 'Wrong setup code' });
      if (lockedNow) {
        clearSessionCookie(res);
        return res.status(423).json({ error: LOCKED, locked: true });
      }
      return res.status(401).json({ error: 'That code did not work. Check the app and type the newest code.' });
    }
    await pool.query('UPDATE admin_users SET totp_enabled_at = NOW(), updated_at = NOW() WHERE id = $1', [admin.id]);
    const backupCodes = await makeBackupCodes(admin.id);
    await logAdminActivity({ req, admin, kind: 'change', action: 'Turned on two-step sign-in', detail: '8 backup codes made' });
    const done = await finishSignIn({ req, res, session, method: 'authenticator app (first setup)' });
    return res.json({ ...done, backupCodes });
  } catch (error) {
    console.error('Admin setup confirm failed:', error.message);
    return res.status(500).json({ error: 'Could not turn on two-step sign-in. Please try again.' });
  }
};

// POST /api/admin/auth/verify { code } or { backupCode } or { emailCode }
const verify = async (req, res) => {
  const session = req.adminSession;
  const admin = adminView(session);
  try {
    if (!session.totp_enabled_at) {
      return res.status(409).json({ error: 'Set up two-step sign-in first.', next: 'setup' });
    }
    const row = (await pool.query(
      'SELECT totp_secret_enc, locked_until, email_code_hash, email_code_expires_at FROM admin_users WHERE id = $1',
      [admin.id]
    )).rows[0];
    if (isLocked(row)) {
      clearSessionCookie(res);
      return res.status(423).json({ error: LOCKED, locked: true });
    }

    let ok = false;
    let method = 'authenticator app';
    if (req.body?.backupCode) {
      method = 'a backup code';
      const used = await pool.query(
        `UPDATE admin_backup_codes SET used_at = NOW()
          WHERE id = (SELECT id FROM admin_backup_codes WHERE admin_id = $1 AND code_hash = $2 AND used_at IS NULL LIMIT 1)
          RETURNING id`,
        [admin.id, hashBackupCode(req.body.backupCode)]
      );
      ok = used.rowCount === 1;
    } else if (req.body?.emailCode) {
      method = 'an emailed code';
      const fresh = row.email_code_expires_at && new Date(row.email_code_expires_at).getTime() > Date.now();
      ok = Boolean(fresh && row.email_code_hash && row.email_code_hash === sha256(`email:${String(req.body.emailCode).replace(/\s/g, '')}`));
    } else {
      ok = verifyTotp(decryptSecret(row.totp_secret_enc), req.body?.code);
    }

    if (!ok) {
      const lockedNow = await registerFailure({ req, admin, action: `Wrong code (${method})` });
      if (lockedNow) {
        clearSessionCookie(res);
        return res.status(423).json({ error: LOCKED, locked: true });
      }
      return res.status(401).json({ error: 'That code did not work. Check it and try again.' });
    }

    const done = await finishSignIn({ req, res, session, method });
    if (method === 'a backup code') {
      const left = await pool.query('SELECT COUNT(*)::int AS n FROM admin_backup_codes WHERE admin_id = $1 AND used_at IS NULL', [admin.id]);
      done.backupCodesLeft = left.rows[0].n;
    }
    return res.json(done);
  } catch (error) {
    console.error('Admin verify failed:', error.message);
    return res.status(500).json({ error: 'Could not check your code. Please try again.' });
  }
};

// POST /api/admin/auth/email-code: backup way to get a code, sent to the work email.
const sendEmailCode = async (req, res) => {
  const session = req.adminSession;
  try {
    if (!session.totp_enabled_at) {
      return res.status(409).json({ error: 'Set up two-step sign-in first.' });
    }
    const code = generateEmailCode();
    await pool.query(
      `UPDATE admin_users SET email_code_hash = $2, email_code_expires_at = NOW() + ($3 || ' minutes')::interval, updated_at = NOW() WHERE id = $1`,
      [session.admin_id, sha256(`email:${code}`), String(EMAIL_CODE_MINUTES)]
    );
    const sent = await sendAdminEmailCode({ to: session.email, name: session.full_name, code });
    await logAdminActivity({ req, admin: adminView(session), kind: 'signin', action: 'Asked for an email code' });
    if (!sent?.sent) {
      return res.status(502).json({ error: 'We could not send the email just now. Use your app or a backup code.' });
    }
    return res.json({ sent: true });
  } catch (error) {
    console.error('Admin email code failed:', error.message);
    return res.status(500).json({ error: 'Could not send a code. Please try again.' });
  }
};

// GET /api/admin/auth/me
const me = async (req, res) => res.json({ admin: req.admin, csrf: req.adminSession.csrf_token });

// POST /api/admin/auth/logout
const logout = async (req, res) => {
  try {
    const session = await loadSession(req);
    if (session && !session.ended) {
      await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE id = $1', [session.id]);
      if (session.stage === 'full') {
        await logAdminActivity({ req, admin: adminView(session), kind: 'signin', action: 'Signed out' });
      }
    }
  } catch (error) {
    console.warn('Admin logout:', error.message);
  }
  clearSessionCookie(res);
  return res.json({ signedOut: true });
};

module.exports = {
  getStatus,
  login,
  getSetup,
  confirmSetup,
  verify,
  sendEmailCode,
  me,
  logout,
  // for tests
  _unknownEmailTries: unknownEmailTries
};
