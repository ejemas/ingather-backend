// Admin Team: who can open the admin dashboard and what each person can do.
// Only owners can add, remove or change people, and each of those asks for a fresh authenticator code.
// New people get an email link to set their own password, then set up two-step sign-in on first sign-in.
const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const { randomToken, sha256 } = require('../utils/adminCrypto');
const { checkFreshCode, CODE_ERROR } = require('../utils/adminStepUp');
const { logAdminActivity } = require('../utils/adminActivity');
const { getPasswordProblem } = require('../utils/passwordPolicy');
const { sendTeamInvite, alertPersonAdded, alertRoleChanged, alertPersonRemoved } = require('../utils/adminEmails');

const ROLES = ['owner', 'admin', 'viewer'];
const ROLE_WORDS = { owner: 'Owner', admin: 'Admin', viewer: 'Viewer' };
const INVITE_HOURS = 72;

const adminUrl = () => (process.env.ADMIN_URL || process.env.FRONTEND_URL || 'https://ingather.app').replace(/\/+$/, '');
const cleanEmail = (v) => String(v || '').trim().toLowerCase().slice(0, 255);
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 120);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

// A password nobody knows, so an invited person cannot sign in until they set their own.
const lockedPassword = () => bcrypt.hash(randomToken(24), 10);

const mapPerson = (row) => ({
  id: row.id,
  name: row.full_name,
  email: row.email,
  role: row.role,
  twoStep: Boolean(row.totp_enabled_at),
  joined: Boolean(row.joined_at) || Boolean(row.last_sign_in_at) || !row.invited_at,
  invitedAt: row.invited_at,
  inviteExpired: Boolean(row.invite_expires_at && new Date(row.invite_expires_at) < new Date()),
  lastSeenAt: row.last_seen_at || row.last_sign_in_at || null,
  backupCodesLeft: row.backup_left,
  lockedUntil: row.locked_until && new Date(row.locked_until) > new Date() ? row.locked_until : null
});

const loadTeam = async () => {
  const result = await pool.query(`
    SELECT u.*, (SELECT MAX(s.last_seen_at) FROM admin_sessions s WHERE s.admin_id = u.id AND s.stage = 'full') AS last_seen_at,
           (SELECT COUNT(*) FROM admin_backup_codes b WHERE b.admin_id = u.id AND b.used_at IS NULL)::int AS backup_left
      FROM admin_users u
     WHERE u.disabled_at IS NULL
     ORDER BY CASE u.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.created_at`);
  return result.rows;
};

// GET /api/admin/team
const listTeam = async (req, res) => {
  try {
    const rows = await loadTeam();
    const owners = rows.filter((r) => r.role === 'owner').length;
    return res.json({
      people: rows.map(mapPerson),
      ownerCount: owners,
      onlyOwner: owners === 1 && req.admin.role === 'owner',
      inviteHours: INVITE_HOURS
    });
  } catch (error) {
    console.error('Admin team list failed:', error.message);
    return res.status(500).json({ error: 'Could not load the team. Please try again.' });
  }
};

const makeInvite = async (db, id) => {
  const token = randomToken(32);
  await db.query(
    `UPDATE admin_users SET invite_token_hash = $2, invite_expires_at = NOW() + ($3 || ' hours')::interval, invited_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [id, sha256(token), String(INVITE_HOURS)]
  );
  return `${adminUrl()}/admin/join?token=${encodeURIComponent(token)}`;
};

const emailInvite = async ({ person, link, by }) => {
  const result = await sendTeamInvite({ to: person.email, name: person.full_name, inviterName: by, role: person.role, link, hours: INVITE_HOURS })
    .catch((e) => ({ sent: false, reason: e.message }));
  return Boolean(result?.sent);
};

// POST /api/admin/team { name, email, role, code }
const addPerson = async (req, res) => {
  const name = cleanName(req.body?.name);
  const email = cleanEmail(req.body?.email);
  const role = ROLES.includes(req.body?.role) ? req.body.role : null;
  if (!name) return res.status(400).json({ error: 'Add their full name.', field: 'name' });
  if (!isEmail(email)) return res.status(400).json({ error: 'Add a valid email address.', field: 'email' });
  if (!role) return res.status(400).json({ error: 'Pick a role.', field: 'role' });
  if (!(await checkFreshCode({ req, code: req.body?.code, action: `Adding ${name}` }))) return res.status(401).json(CODE_ERROR);

  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    const existing = await client.query('SELECT * FROM admin_users WHERE LOWER(email) = $1 FOR UPDATE', [email]);
    let person;
    if (existing.rows[0] && !existing.rows[0].disabled_at) {
      await client.query('ROLLBACK');
      open = false;
      return res.status(409).json({ error: `${email} is already on the team.`, field: 'email' });
    }
    if (existing.rows[0]) {
      // Someone removed before is being added again: start them fresh.
      const updated = await client.query(
        `UPDATE admin_users SET full_name = $2, role = $3, password_hash = $4, totp_secret_enc = NULL, totp_enabled_at = NULL,
                failed_attempts = 0, locked_until = NULL, disabled_at = NULL, joined_at = NULL, last_sign_in_at = NULL,
                created_by = $5, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [existing.rows[0].id, name, role, await lockedPassword(), req.admin.id]
      );
      await client.query('DELETE FROM admin_backup_codes WHERE admin_id = $1', [existing.rows[0].id]);
      person = updated.rows[0];
    } else {
      const created = await client.query(
        `INSERT INTO admin_users (email, full_name, role, password_hash, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [email, name, role, await lockedPassword(), req.admin.id]
      );
      person = created.rows[0];
    }
    const link = await makeInvite(client, person.id);
    await client.query('COMMIT');
    open = false;

    const emailSent = await emailInvite({ person, link, by: req.admin.name });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Added a person', detail: `${name} (${email}) as ${ROLE_WORDS[role]}${emailSent ? '' : ', but the invite email did not send'}` });
    alertPersonAdded({ name, email, role, by: req.admin.name });
    // The owner may pass the link on themselves if the email did not go out.
    return res.status(201).json({ person: mapPerson({ ...person, invited_at: new Date() }), emailSent, inviteLink: emailSent ? null : link });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    console.error('Admin add person failed:', error.message);
    return res.status(500).json({ error: 'Could not add this person. Please try again.' });
  } finally {
    client.release();
  }
};

const findPerson = async (id) => {
  const n = parseInt(id, 10);
  if (!Number.isInteger(n) || n < 1) return null;
  const result = await pool.query('SELECT * FROM admin_users WHERE id = $1 AND disabled_at IS NULL', [n]);
  return result.rows[0] || null;
};

const ownerCount = async () => (await pool.query(`SELECT COUNT(*)::int AS n FROM admin_users WHERE role = 'owner' AND disabled_at IS NULL`)).rows[0].n;

// POST /api/admin/team/:id/role { role, code }
const changeRole = async (req, res) => {
  const role = ROLES.includes(req.body?.role) ? req.body.role : null;
  if (!role) return res.status(400).json({ error: 'Pick a role.' });
  try {
    const person = await findPerson(req.params.id);
    if (!person) return res.status(404).json({ error: 'That person is not on the team.' });
    if (person.role === role) return res.json({ person: mapPerson(person) });
    if (person.role === 'owner' && (await ownerCount()) <= 1) {
      return res.status(409).json({ error: 'There must always be at least one owner. Make someone else an owner first.' });
    }
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Changing ${person.full_name}'s role` }))) return res.status(401).json(CODE_ERROR);
    const updated = await pool.query('UPDATE admin_users SET role = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [person.id, role]);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Changed a role', detail: `${person.full_name} from ${ROLE_WORDS[person.role]} to ${ROLE_WORDS[role]}` });
    alertRoleChanged({ name: person.full_name, from: person.role, to: role, by: req.admin.name });
    return res.json({ person: mapPerson(updated.rows[0]) });
  } catch (error) {
    console.error('Admin change role failed:', error.message);
    return res.status(500).json({ error: 'Could not change the role. Please try again.' });
  }
};

// POST /api/admin/team/:id/remove { code }  (kept in the table, marked removed, so the activity log still reads well)
const removePerson = async (req, res) => {
  try {
    const person = await findPerson(req.params.id);
    if (!person) return res.status(404).json({ error: 'That person is not on the team.' });
    if (person.id === req.admin.id) return res.status(409).json({ error: 'You cannot remove yourself. Ask another owner.' });
    if (person.role === 'owner' && (await ownerCount()) <= 1) {
      return res.status(409).json({ error: 'There must always be at least one owner.' });
    }
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Removing ${person.full_name}` }))) return res.status(401).json(CODE_ERROR);
    await pool.query(
      `UPDATE admin_users SET disabled_at = NOW(), invite_token_hash = NULL, invite_expires_at = NULL, updated_at = NOW() WHERE id = $1`,
      [person.id]
    );
    await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE admin_id = $1 AND revoked_at IS NULL', [person.id]);
    await pool.query('UPDATE help_tickets SET assigned_admin_id = NULL, assigned_admin_name = NULL WHERE assigned_admin_id = $1 AND status <> \'solved\'', [person.id]).catch(() => {});
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Removed a person', detail: `${person.full_name} (${person.email}), signed out straight away` });
    alertPersonRemoved({ name: person.full_name, email: person.email, by: req.admin.name });
    return res.json({ removed: true });
  } catch (error) {
    console.error('Admin remove person failed:', error.message);
    return res.status(500).json({ error: 'Could not remove this person. Please try again.' });
  }
};

// POST /api/admin/team/:id/reset-two-step { code }: for a lost phone. They set it up again on their next sign-in.
const resetTwoStep = async (req, res) => {
  try {
    const person = await findPerson(req.params.id);
    if (!person) return res.status(404).json({ error: 'That person is not on the team.' });
    if (person.id === req.admin.id) return res.status(409).json({ error: 'Ask another owner to reset your two-step sign-in.' });
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Resetting ${person.full_name}'s two-step sign-in` }))) return res.status(401).json(CODE_ERROR);
    await pool.query('UPDATE admin_users SET totp_secret_enc = NULL, totp_enabled_at = NULL, failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $1', [person.id]);
    await pool.query('DELETE FROM admin_backup_codes WHERE admin_id = $1', [person.id]);
    await pool.query('UPDATE admin_sessions SET revoked_at = NOW() WHERE admin_id = $1 AND revoked_at IS NULL', [person.id]);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Reset two-step sign-in', detail: `${person.full_name}: signed out, sets up the app again on next sign-in` });
    const fresh = await findPerson(person.id);
    return res.json({ person: mapPerson(fresh) });
  } catch (error) {
    console.error('Admin reset two-step failed:', error.message);
    return res.status(500).json({ error: 'Could not reset two-step sign-in. Please try again.' });
  }
};

// POST /api/admin/team/:id/resend  (a new invite link; the old one stops working)
const resendInvite = async (req, res) => {
  try {
    const person = await findPerson(req.params.id);
    if (!person) return res.status(404).json({ error: 'That person is not on the team.' });
    if (person.joined_at || person.last_sign_in_at) return res.status(409).json({ error: 'They have already set their password.' });
    const link = await makeInvite(pool, person.id);
    const emailSent = await emailInvite({ person, link, by: req.admin.name });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Resent a team invite', detail: `${person.full_name} (${person.email})${emailSent ? '' : ', but the email did not send'}` });
    return res.json({ emailSent, inviteLink: emailSent ? null : link });
  } catch (error) {
    console.error('Admin resend invite failed:', error.message);
    return res.status(500).json({ error: 'Could not resend the invite. Please try again.' });
  }
};

// ---------- Public: the invited person sets their password ----------

const findInvite = async (token) => {
  if (!token || String(token).length > 200) return null;
  const result = await pool.query(
    `SELECT * FROM admin_users WHERE invite_token_hash = $1 AND invite_expires_at > NOW() AND disabled_at IS NULL`,
    [sha256(String(token))]
  );
  return result.rows[0] || null;
};

// GET /api/admin/join/:token
const checkInvite = async (req, res) => {
  try {
    const person = await findInvite(req.params.token);
    if (!person) return res.status(404).json({ error: 'This invite link has expired or was already used. Ask the owner to send a new one.' });
    return res.json({ name: person.full_name, email: person.email, role: person.role });
  } catch (error) {
    return res.status(500).json({ error: 'Could not check this link. Please try again.' });
  }
};

// POST /api/admin/join { token, password }
const acceptInvite = async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  try {
    const person = await findInvite(req.body?.token);
    if (!person) return res.status(404).json({ error: 'This invite link has expired or was already used. Ask the owner to send a new one.' });
    if (password.length < 12) return res.status(400).json({ error: 'Use at least 12 characters.' });
    const problem = getPasswordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    const hash = await bcrypt.hash(password, 12);
    await pool.query(
      `UPDATE admin_users SET password_hash = $2, invite_token_hash = NULL, invite_expires_at = NULL, joined_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [person.id, hash]
    );
    await logAdminActivity({ req, admin: { id: person.id, name: person.full_name, email: person.email }, kind: 'change', action: 'Joined the team', detail: 'Set a password from the invite email' });
    return res.json({ email: person.email });
  } catch (error) {
    console.error('Admin accept invite failed:', error.message);
    return res.status(500).json({ error: 'Could not set your password. Please try again.' });
  }
};

module.exports = { listTeam, addPerson, changeRole, removePerson, resetTwoStep, resendInvite, checkInvite, acceptInvite };
