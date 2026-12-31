// Admin payout reminders (Jan 2027), owners only: switching each one on or off, seeing who gets one next,
// and sending one now. The sending itself is in utils/payoutReminders.js.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { ticketsReady } = require('../utils/ticketSales');
const reminders = require('../utils/payoutReminders');
const { displayName } = require('./adminOrgsController');

const NAMES = { coming: 'Money coming on Monday', no_bank: 'Bank account missing', event_close: 'Event is close', owner: 'Reminder to owners' };

const sendError = (res, error, fallback) => {
  if (reminders.isMissingTable(error)) return res.status(503).json({ error: 'Run the admin update SQL file in Supabase first.' });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

// GET /api/admin/payout-reminders
const getReminders = async (req, res) => {
  try {
    if (!(await ticketsReady())) return res.json({ ready: false });
    const now = new Date();
    const [settings, { payday, list }] = await Promise.all([reminders.getSettings(), reminders.upcoming(now)]);
    const done = (await pool.query('SELECT dedupe, status, sent_at FROM payout_reminders WHERE dedupe = ANY($1::text[])', [list.map((item) => item.dedupe)])).rows;
    const byKey = new Map(done.map((row) => [row.dedupe, row]));
    const friday = reminders.fridaySend(now);
    return res.json({
      ready: true,
      settings,
      sendAt: friday.at,
      sendPassed: friday.passed,
      payday,
      total: list.reduce((sum, item) => sum + item.due, 0),
      list: list.map((item) => ({
        churchId: item.churchId, organiser: displayName(item.person), amount: item.due, kind: item.kind,
        events: item.events.map((event) => ({ title: event.title, date: event.eventDate })),
        status: byKey.get(item.dedupe)?.status || null, sentAt: byKey.get(item.dedupe)?.sent_at || null
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load reminders. Please try again.');
  }
};

// POST /api/admin/payout-reminders/settings { kind, enabled }
const saveSetting = async (req, res) => {
  const kind = String(req.body?.kind || '');
  const enabled = req.body?.enabled === true;
  if (!reminders.KINDS.includes(kind) || typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Refresh the page and try again.' });
  try {
    await pool.query(
      `INSERT INTO payout_reminder_settings (kind, enabled, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (kind) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [kind, enabled, String(req.admin.name || '').slice(0, 120)]
    );
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: `Turned a reminder ${enabled ? 'on' : 'off'}`, detail: NAMES[kind] });
    return res.json({ settings: await reminders.getSettings() });
  } catch (error) {
    return sendError(res, error, 'Could not save this. Please try again.');
  }
};

// POST /api/admin/payout-reminders/send { churchId }  -> this week's reminder, now instead of on Friday
const sendNow = async (req, res) => {
  try {
    if (!(await ticketsReady())) return res.status(503).json({ error: 'Ticket sales are not switched on yet.' });
    const { payday, list } = await reminders.upcoming();
    const item = list.find((entry) => entry.churchId === Number(req.body?.churchId));
    if (!item) return res.status(409).json({ error: 'This organiser has nothing coming on Monday now. Refresh the page.' });
    const result = await reminders.sendWeekly(item, payday);
    if (!result.claimed) return res.status(409).json({ error: 'They already got a reminder for this payout.' });
    if (!result.sent) return res.status(502).json({ error: 'The email could not be sent. Please try again in a few minutes.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent a payout reminder', detail: displayName(item.person) });
    return res.json({ sent: true, organiser: displayName(item.person) });
  } catch (error) {
    return sendError(res, error, 'Could not send this reminder. Please try again.');
  }
};

module.exports = { getReminders, saveSetting, sendNow };
