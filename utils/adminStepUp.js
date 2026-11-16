// "Code again for big actions": checks a fresh code from the signed-in person's authenticator app.
const pool = require('../config/database');
const { decryptSecret, verifyTotp } = require('./adminCrypto');
const { logAdminActivity } = require('./adminActivity');

const checkFreshCode = async ({ req, code, action }) => {
  const me = await pool.query('SELECT totp_secret_enc FROM admin_users WHERE id = $1 AND totp_enabled_at IS NOT NULL', [req.admin.id]);
  let secret = null;
  try { secret = decryptSecret(me.rows[0]?.totp_secret_enc); } catch (e) { secret = null; }
  if (secret && verifyTotp(secret, code)) return true;
  await logAdminActivity({ req, admin: req.admin, kind: 'failed', action: 'Wrong code for a big action', detail: `${action} was not done` });
  return false;
};

const CODE_ERROR = { error: 'That code did not work. Type the newest code from your authenticator app.', codeError: true };

module.exports = { checkFreshCode, CODE_ERROR };
