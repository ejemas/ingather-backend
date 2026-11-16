// Admin Broadcasts: a message that shows in every organiser's notifications in their dashboard.
// Uses the same notifications table the organiser dashboard already reads, so nothing changes there.
// Sending needs a fresh code from the sender's authenticator app, and every owner is emailed about it.
const pool = require('../config/database');
const { decryptSecret, verifyTotp } = require('../utils/adminCrypto');
const { logAdminActivity } = require('../utils/adminActivity');
const { checkFreshCode, CODE_ERROR } = require('../utils/adminStepUp');
const { sendBroadcastTest, alertBroadcastSent } = require('../utils/adminEmails');

const TITLE_MAX = 120;
const MESSAGE_MAX = 1000;

const readInput = (body = {}) => {
  const title = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim() : '';
  const message = typeof body.message === 'string' ? body.message.replace(/\r\n/g, '\n').trim() : '';
  if (!title) return { error: 'Add a title.' };
  if (title.length > TITLE_MAX) return { error: `Keep the title under ${TITLE_MAX} characters.` };
  if (!message) return { error: 'Write the message.' };
  if (message.length > MESSAGE_MAX) return { error: `Keep the message under ${MESSAGE_MAX} characters.` };
  return { title, message };
};

// GET /api/admin/broadcasts
// Read rate = organisations that opened their notifications after it was sent,
// out of the organisations that existed when it was sent.
const listBroadcasts = async (req, res) => {
  try {
    const [audience, sent] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM churches'),
      pool.query(`SELECT n.id, n.title, n.message, n.created_at,
          (SELECT COUNT(*) FROM churches c WHERE c.created_at <= n.created_at)::int AS reach,
          (SELECT COUNT(*) FROM notification_reads r JOIN churches c ON c.id = r.church_id
            WHERE r.notification_id = n.id AND c.created_at <= n.created_at)::int AS reads
        FROM notifications n WHERE n.church_id IS NULL ORDER BY n.created_at DESC, n.id DESC LIMIT 50`)
    ]);
    return res.json({
      audience: audience.rows[0].n,
      sent: sent.rows.map((r) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        createdAt: r.created_at,
        reach: r.reach,
        reads: r.reads,
        readPct: r.reach ? Math.round((r.reads / r.reach) * 100) : 0
      }))
    });
  } catch (error) {
    console.error('Admin broadcasts list failed:', error.message);
    return res.status(500).json({ error: 'Could not load broadcasts. Please try again.' });
  }
};

// POST /api/admin/broadcasts/test { title, message }: emails it to you only.
const sendTest = async (req, res) => {
  const input = readInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  try {
    const result = await sendBroadcastTest({ to: req.admin.email, name: req.admin.name, title: input.title, message: input.message });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent a test broadcast', detail: `"${input.title}" to ${req.admin.email} only` });
    if (!result?.sent) return res.status(502).json({ error: 'The test email could not be sent. Check the email settings.' });
    return res.json({ sentTo: req.admin.email });
  } catch (error) {
    console.error('Admin broadcast test failed:', error.message);
    return res.status(500).json({ error: 'Could not send the test. Please try again.' });
  }
};

// POST /api/admin/broadcasts { title, message, code }
const sendBroadcast = async (req, res) => {
  const input = readInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  try {
    // Ask for the authenticator code again: this reaches every organiser and cannot be unsent.
    const me = await pool.query('SELECT totp_secret_enc FROM admin_users WHERE id = $1 AND totp_enabled_at IS NOT NULL', [req.admin.id]);
    let secret = null;
    try { secret = decryptSecret(me.rows[0]?.totp_secret_enc); } catch (e) { secret = null; }
    if (!secret || !verifyTotp(secret, req.body?.code)) {
      await logAdminActivity({ req, admin: req.admin, kind: 'failed', action: 'Wrong code for a broadcast', detail: `"${input.title}" was not sent` });
      return res.status(401).json({ error: 'That code did not work. Type the newest code from your authenticator app.', codeError: true });
    }

    const created = await pool.query(
      'INSERT INTO notifications (title, message) VALUES ($1, $2) RETURNING id, title, message, created_at',
      [input.title, input.message]
    );
    const reach = (await pool.query('SELECT COUNT(*)::int AS n FROM churches')).rows[0].n;
    const row = created.rows[0];

    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent a broadcast', detail: `"${row.title}" to ${reach} organisations` });
    const when = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    alertBroadcastSent({ title: row.title, adminName: req.admin.name, reached: reach, when });

    return res.status(201).json({
      broadcast: { id: row.id, title: row.title, message: row.message, createdAt: row.created_at, reach, reads: 0, readPct: 0 }
    });
  } catch (error) {
    console.error('Admin broadcast send failed:', error.message);
    return res.status(500).json({ error: 'Could not send the broadcast. Nothing was sent. Please try again.' });
  }
};

// POST /api/admin/broadcasts/:id/delete { code }
// Removes it from every organiser's notifications (their read marks go with it).
const deleteBroadcast = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(404).json({ error: 'That broadcast is already gone.' });
  try {
    const found = await pool.query('SELECT id, title FROM notifications WHERE id = $1 AND church_id IS NULL', [id]);
    if (!found.rows[0]) return res.status(404).json({ error: 'That broadcast is already gone.' });
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Deleting the broadcast "${found.rows[0].title}"` }))) {
      return res.status(401).json(CODE_ERROR);
    }
    await pool.query('DELETE FROM notifications WHERE id = $1 AND church_id IS NULL', [id]);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Deleted a broadcast', detail: `"${found.rows[0].title}", removed from every organiser's notifications` });
    return res.json({ deleted: true });
  } catch (error) {
    console.error('Admin broadcast delete failed:', error.message);
    return res.status(500).json({ error: 'Could not delete the broadcast. Please try again.' });
  }
};

module.exports = { listBroadcasts, sendTest, sendBroadcast, deleteBroadcast, readInput, TITLE_MAX, MESSAGE_MAX };
