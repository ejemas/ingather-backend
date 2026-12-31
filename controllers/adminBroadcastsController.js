// Admin Broadcasts: a message that shows in every organiser's notifications in their dashboard.
// Uses the same notifications table the organiser dashboard already reads, so nothing changes there.
// Sending needs a fresh code from the sender's authenticator app, and every owner is emailed about it.
const pool = require('../config/database');
const { decryptSecret, verifyTotp } = require('../utils/adminCrypto');
const { logAdminActivity } = require('../utils/adminActivity');
const { checkFreshCode, CODE_ERROR } = require('../utils/adminStepUp');
const { sendBroadcastTest, alertBroadcastSent } = require('../utils/adminEmails');

const { statsSql } = require('./adminOrgsController');

// Who a broadcast can go to. City pages have no plan of their own, so they are not in "free".
const AUDIENCES = {
  all: { words: 'everyone' },
  free: { words: 'on the Free plan', sql: 'month_plan IS NULL AND event_plan IS NULL AND parent_church_id IS NULL' },
  paid: { words: 'on a paid plan', sql: 'on_paid_plan' },
  selling: { words: 'selling tickets', sql: 'selling' },
  ending: { words: 'monthly plan ends in 7 days', sql: "month_ends < NOW() + INTERVAL '7 days'" },
  none: { words: 'no event yet', sql: "state = 'none' AND NOT has_page" }
};
const NOT_SUSPENDED = 'suspended_at IS NULL';
const groupId = (value) => (/^g\d+$/.test(String(value)) ? Number(String(value).slice(1)) : 0);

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
    const sql = await statsSql();
    const [audience, sent, groups, sizes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM churches'),
      pool.query(`SELECT n.id, n.title, n.message, n.created_at,
          (SELECT COUNT(*) FROM churches c WHERE c.created_at <= n.created_at)::int AS reach,
          (SELECT COUNT(*) FROM notification_reads r JOIN churches c ON c.id = r.church_id
            WHERE r.notification_id = n.id AND c.created_at <= n.created_at)::int AS reads
        FROM notifications n WHERE n.church_id IS NULL ORDER BY n.created_at DESC, n.id DESC LIMIT 50`),
      // Broadcasts to a chosen group. Empty until sql/2027-01-02-admin-update.sql has run.
      pool.query(`SELECT 'g' || g.id AS id, g.title, g.message, g.audience, g.created_at, g.reach,
          (SELECT COUNT(*) FROM notification_reads r JOIN notifications n ON n.id = r.notification_id WHERE n.broadcast_group_id = g.id)::int AS reads
        FROM broadcast_groups g ORDER BY g.created_at DESC LIMIT 50`).catch((error) => { if (error.code !== '42P01') throw error; return { rows: [], missing: true }; }),
      pool.query(`${sql} SELECT ${Object.entries(AUDIENCES).filter(([, group]) => group.sql).map(([key, group]) => `COUNT(*) FILTER (WHERE ${group.sql})::int AS ${key}`).join(', ')} FROM org WHERE ${NOT_SUSPENDED}`)
    ]);
    return res.json({
      audience: audience.rows[0].n,
      groups: groups.missing ? null : { all: audience.rows[0].n, ...sizes.rows[0] },
      sent: [...sent.rows, ...groups.rows].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 50).map((r) => ({
        audience: r.audience || 'all',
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

// Each organiser in the group gets their own notification, so nothing changes in their dashboard.
const sendToGroup = async ({ req, res, input, audience }) => {
  const group = AUDIENCES[audience];
  const sql = await statsSql();
  const client = await pool.connect();
  let row;
  try {
    await client.query('BEGIN');
    const ids = (await client.query(`${sql} SELECT id FROM org WHERE ${NOT_SUSPENDED} AND ${group.sql}`)).rows.map((org) => org.id);
    if (!ids.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Nobody is in this group right now, so nothing was sent.' });
    }
    row = (await client.query(
      'INSERT INTO broadcast_groups (title, message, audience, reach, sent_by) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [input.title, input.message, audience, ids.length, String(req.admin.name || '').slice(0, 120)]
    )).rows[0];
    await client.query(
      'INSERT INTO notifications (title, message, church_id, broadcast_group_id) SELECT $1, $2, id, $3 FROM UNNEST($4::int[]) AS id',
      [input.title, input.message, row.id, ids]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent a broadcast', detail: `"${row.title}" to ${row.reach} organisations (${group.words})` });
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  alertBroadcastSent({ title: row.title, adminName: req.admin.name, reached: row.reach, when, group: group.words });
  return res.status(201).json({
    broadcast: { id: `g${row.id}`, audience, title: row.title, message: row.message, createdAt: row.created_at, reach: row.reach, reads: 0, readPct: 0 }
  });
};

// POST /api/admin/broadcasts { title, message, code, audience? }
const sendBroadcast = async (req, res) => {
  const input = readInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const audience = String(req.body?.audience || 'all');
  if (!Object.prototype.hasOwnProperty.call(AUDIENCES, audience)) return res.status(400).json({ error: 'Choose who gets it.' });
  try {
    // Ask for the authenticator code again: this reaches every organiser and cannot be unsent.
    const me = await pool.query('SELECT totp_secret_enc FROM admin_users WHERE id = $1 AND totp_enabled_at IS NOT NULL', [req.admin.id]);
    let secret = null;
    try { secret = decryptSecret(me.rows[0]?.totp_secret_enc); } catch (e) { secret = null; }
    if (!secret || !verifyTotp(secret, req.body?.code)) {
      await logAdminActivity({ req, admin: req.admin, kind: 'failed', action: 'Wrong code for a broadcast', detail: `"${input.title}" was not sent` });
      return res.status(401).json({ error: 'That code did not work. Type the newest code from your authenticator app.', codeError: true });
    }

    if (audience !== 'all') return await sendToGroup({ req, res, input, audience });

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
  const group = groupId(req.params.id);
  const id = group || parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(404).json({ error: 'That broadcast is already gone.' });
  try {
    const found = await pool.query(group ? 'SELECT id, title FROM broadcast_groups WHERE id = $1' : 'SELECT id, title FROM notifications WHERE id = $1 AND church_id IS NULL', [id]);
    if (!found.rows[0]) return res.status(404).json({ error: 'That broadcast is already gone.' });
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Deleting the broadcast "${found.rows[0].title}"` }))) {
      return res.status(401).json(CODE_ERROR);
    }
    await pool.query(group ? 'DELETE FROM broadcast_groups WHERE id = $1' : 'DELETE FROM notifications WHERE id = $1 AND church_id IS NULL', [id]);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Deleted a broadcast', detail: `"${found.rows[0].title}", removed from every organiser's notifications` });
    return res.json({ deleted: true });
  } catch (error) {
    console.error('Admin broadcast delete failed:', error.message);
    return res.status(500).json({ error: 'Could not delete the broadcast. Please try again.' });
  }
};

module.exports = { listBroadcasts, sendTest, sendBroadcast, deleteBroadcast, readInput, TITLE_MAX, MESSAGE_MAX };
