// Admin Waitlist: review people waiting to join, then invite or turn them down.
// Uses the same invite link and invite email as the older /admin/waitlist page,
// so a person invited from here signs up exactly the same way.
const pool = require('../config/database');
const { sendWaitlistInviteEmail } = require('../utils/emailService');
const { createInviteToken, hashInviteToken, inviteExpiresAt } = require('../utils/waitlistInviteService');
const { logAdminActivity } = require('../utils/adminActivity');

const PAGE_SIZE = 25;
const EXPORT_LIMIT = 10000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Tab name on the page -> status in the database
const TABS = {
  waiting: ['pending'],
  invited: ['invited'],
  signedup: ['accepted'],
  rejected: ['rejected'],
  all: ['pending', 'invited', 'accepted', 'rejected']
};

const ORDER = {
  // Soonest upcoming event first, so the most urgent come first. Past or unset dates go last.
  waiting: `CASE WHEN w.upcoming_event_at >= NOW() THEN 0 WHEN w.upcoming_event_at IS NULL THEN 2 ELSE 1 END,
            CASE WHEN w.upcoming_event_at >= NOW() THEN w.upcoming_event_at END ASC,
            w.created_at DESC`,
  invited: 'w.invited_at DESC NULLS LAST, w.created_at DESC',
  signedup: 'w.accepted_at DESC NULLS LAST, w.created_at DESC',
  rejected: 'w.rejected_at DESC NULLS LAST, w.created_at DESC',
  all: 'w.created_at DESC'
};

const baseUrl = () => (process.env.FRONTEND_URL || 'https://ingather.app').replace(/\/+$/, '');

const mapLead = (row) => ({
  id: row.id,
  firstName: row.first_name,
  lastName: row.last_name,
  email: row.email,
  organisation: row.organization_name,
  eventSize: row.event_size,
  nextEventAt: row.upcoming_event_at,
  status: row.status,
  joinedAt: row.created_at,
  invitedAt: row.invited_at,
  inviteExpiresAt: row.invite_expires_at,
  acceptedAt: row.accepted_at,
  rejectedAt: row.rejected_at,
  signedUpAs: row.church_name || null
});

const whereFor = (tab, q) => {
  const params = [TABS[tab]];
  let where = 'w.status = ANY($1)';
  const search = String(q || '').trim().slice(0, 120);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where += ` AND (w.first_name || ' ' || w.last_name ILIKE $2 OR w.email ILIKE $2 OR COALESCE(w.organization_name, '') ILIKE $2)`;
  }
  return { where, params };
};

const leadName = (lead) => `${lead.first_name} ${lead.last_name}`.trim();

// Admins (helpers) can only act on people still waiting.
const notWaitingForHelper = (req, lead) => req.admin?.role === 'admin' && lead.status !== 'pending';
const NOT_WAITING = { error: 'This person is no longer waiting. Only the owner can change them now.' };

// GET /api/admin/waitlist?tab=waiting&q=&page=1
const listLeads = async (req, res) => {
  // Admins (helpers) only work with people still waiting.
  const onlyWaiting = req.admin?.role === 'admin';
  const tab = !onlyWaiting && Object.prototype.hasOwnProperty.call(TABS, req.query.tab) ? req.query.tab : 'waiting';
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { where, params } = whereFor(tab, req.query.q);
  try {
    const [rows, total, counts] = await Promise.all([
      pool.query(
        `SELECT w.*, c.church_name
           FROM waitlist_leads w
           LEFT JOIN churches c ON c.id = w.accepted_church_id
          WHERE ${where}
          ORDER BY ${ORDER[tab]}
          LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        params
      ),
      pool.query(`SELECT COUNT(*)::int AS n FROM waitlist_leads w WHERE ${where}`, params),
      pool.query(`SELECT status, COUNT(*)::int AS n FROM waitlist_leads GROUP BY status`)
    ]);
    const byStatus = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
    return res.json({
      tab,
      page,
      pageSize: PAGE_SIZE,
      total: total.rows[0].n,
      leads: rows.rows.map(mapLead),
      counts: onlyWaiting ? { waiting: byStatus.pending || 0 } : {
        waiting: byStatus.pending || 0,
        invited: byStatus.invited || 0,
        signedup: byStatus.accepted || 0,
        rejected: byStatus.rejected || 0,
        all: Object.values(byStatus).reduce((a, b) => a + b, 0)
      },
      onlyWaiting,
      inviteDays: Math.round((inviteExpiresAt().getTime() - Date.now()) / 86400000)
    });
  } catch (error) {
    console.error('Admin waitlist list failed:', error.message);
    return res.status(500).json({ error: 'Could not load the waitlist. Please try again.' });
  }
};

const findLead = async (id) => {
  if (!UUID.test(String(id))) return null;
  const result = await pool.query('SELECT * FROM waitlist_leads WHERE id = $1', [id]);
  return result.rows[0] || null;
};

// POST /api/admin/waitlist/:id/invite  { test: true } sends a preview to you only.
const inviteLead = async (req, res) => {
  try {
    const lead = await findLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
    if (notWaitingForHelper(req, lead)) return res.status(403).json(NOT_WAITING);
    if (lead.status === 'accepted') return res.status(409).json({ error: `${leadName(lead)} has already signed up.` });

    // Test mode: the real invite email, sent to you, with a link that does not work.
    // Nothing about the person changes and they get no email.
    if (req.body?.test === true) {
      const result = await sendWaitlistInviteEmail({
        email: req.admin.email,
        firstName: lead.first_name,
        inviteLink: `${baseUrl()}/register?invite=preview-only`
      });
      await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent a test invite', detail: `Preview of the invite for ${leadName(lead)}, sent to ${req.admin.email}` });
      if (!result.sent) return res.status(502).json({ error: 'The test email could not be sent. Check the email settings.' });
      return res.json({ test: true, sentTo: req.admin.email });
    }

    const token = createInviteToken();
    const updated = await pool.query(
      `UPDATE waitlist_leads
          SET status = 'invited', invite_token_hash = $2, invite_expires_at = $3, invited_at = NOW(), rejected_at = NULL
        WHERE id = $1 AND status IN ('pending', 'invited', 'rejected')
        RETURNING *`,
      [lead.id, hashInviteToken(token), inviteExpiresAt()]
    );
    if (!updated.rows.length) return res.status(409).json({ error: `${leadName(lead)} has already signed up.` });

    const row = updated.rows[0];
    const result = await sendWaitlistInviteEmail({
      email: row.email,
      firstName: row.first_name,
      inviteLink: `${baseUrl()}/register?invite=${encodeURIComponent(token)}`
    });
    const resend = lead.status === 'invited';
    await logAdminActivity({
      req,
      admin: req.admin,
      kind: 'change',
      action: resend ? 'Resent an invite' : 'Invited from the waitlist',
      detail: `${leadName(row)} (${row.email})${result.sent ? '' : ', but the email did not send'}`
    });
    return res.json({ lead: mapLead(row), emailSent: Boolean(result.sent), resend });
  } catch (error) {
    console.error('Admin waitlist invite failed:', error.message);
    return res.status(500).json({ error: 'Could not send the invite. Please try again.' });
  }
};

// POST /api/admin/waitlist/:id/reject
const rejectLead = async (req, res) => {
  try {
    const lead = await findLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
    if (notWaitingForHelper(req, lead)) return res.status(403).json(NOT_WAITING);
    const updated = await pool.query(
      `UPDATE waitlist_leads
          SET status = 'rejected', rejected_at = NOW(), invite_token_hash = NULL, invite_expires_at = NULL
        WHERE id = $1 AND status <> 'accepted'
        RETURNING *`,
      [lead.id]
    );
    if (!updated.rows.length) return res.status(409).json({ error: `${leadName(lead)} has already signed up.` });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Rejected from the waitlist', detail: `${leadName(lead)} (${lead.email})` });
    return res.json({ lead: mapLead(updated.rows[0]) });
  } catch (error) {
    console.error('Admin waitlist reject failed:', error.message);
    return res.status(500).json({ error: 'Could not reject. Please try again.' });
  }
};

// POST /api/admin/waitlist/:id/revoke  (cancel an invite; the link stops working)
const revokeInvite = async (req, res) => {
  try {
    const lead = await findLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
    const updated = await pool.query(
      `UPDATE waitlist_leads
          SET status = 'pending', invite_token_hash = NULL, invite_expires_at = NULL, invited_at = NULL, rejected_at = NULL
        WHERE id = $1 AND status = 'invited'
        RETURNING *`,
      [lead.id]
    );
    if (!updated.rows.length) return res.status(409).json({ error: 'This invite was already used or cancelled.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Cancelled an invite', detail: `${leadName(lead)} (${lead.email}) is back to waiting` });
    return res.json({ lead: mapLead(updated.rows[0]) });
  } catch (error) {
    console.error('Admin waitlist revoke failed:', error.message);
    return res.status(500).json({ error: 'Could not cancel the invite. Please try again.' });
  }
};

const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  // Stop spreadsheet apps from running a cell as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const STATUS_WORDS = { pending: 'Waiting', invited: 'Invited', accepted: 'Signed up', rejected: 'Rejected' };

// GET /api/admin/waitlist/export?tab=&q=
const exportLeads = async (req, res) => {
  const tab = Object.prototype.hasOwnProperty.call(TABS, req.query.tab) ? req.query.tab : 'waiting';
  const { where, params } = whereFor(tab, req.query.q);
  try {
    const result = await pool.query(
      `SELECT w.*, c.church_name FROM waitlist_leads w
         LEFT JOIN churches c ON c.id = w.accepted_church_id
        WHERE ${where} ORDER BY ${ORDER[tab]} LIMIT ${EXPORT_LIMIT}`,
      params
    );
    const iso = (v) => (v ? new Date(v).toISOString() : '');
    const lines = [
      ['First name', 'Last name', 'Email', 'Organisation', 'Event size', 'Next event', 'Joined', 'Status', 'Invited', 'Signed up'].join(','),
      ...result.rows.map((r) => [
        r.first_name, r.last_name, r.email, r.organization_name, r.event_size, iso(r.upcoming_event_at),
        iso(r.created_at), STATUS_WORDS[r.status] || r.status, iso(r.invited_at), iso(r.accepted_at)
      ].map(csvCell).join(','))
    ];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported the waitlist', detail: `${result.rows.length} rows (${tab}${req.query.q ? `, search "${String(req.query.q).slice(0, 40)}"` : ''})` });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ingather-waitlist-${tab}-${stamp}.csv"`);
    return res.send(`﻿${lines.join('\r\n')}`);
  } catch (error) {
    console.error('Admin waitlist export failed:', error.message);
    return res.status(500).json({ error: 'Could not export. Please try again.' });
  }
};

module.exports = { listLeads, inviteLead, rejectLead, revokeInvite, exportLeads, csvCell };
