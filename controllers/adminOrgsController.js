// Admin Organisations: every account on Ingather, with totals only.
// Never returns guest names, phone numbers, emails or answers.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');

const PAGE_SIZE = 25;
const EXPORT_LIMIT = 10000;
const QUIET_DAYS = 60;

const TYPE_LABELS = {
  church: 'Church',
  communityGathering: 'Community',
  techMeetup: 'Tech meetup',
  conference: 'Conference',
  seminar: 'Seminar',
  bootcamp: 'Bootcamp',
  corporateEvent: 'Business',
  general: 'General event'
};

const TABS = ['all', 'active', 'quiet', 'none'];

// One row per organisation with its totals. "Today" is Nigeria time, like organisers' event dates.
const STATS_SQL = `
  WITH today AS (SELECT (NOW() AT TIME ZONE 'Africa/Lagos')::date AS d),
  ev AS (
    SELECT p.church_id, COUNT(*)::int AS events, MAX(p.date) AS last_event
      FROM programs p, today WHERE p.date <= today.d GROUP BY p.church_id
  ),
  att AS (
    SELECT p.church_id, COUNT(a.id)::int AS checked_in
      FROM attendees a JOIN programs p ON p.id = a.program_id
     WHERE a.status = 'checked_in' GROUP BY p.church_id
  ),
  org AS (
    SELECT c.id, c.church_name, c.branch_name, c.email, c.location, COALESCE(c.organization_type, 'general') AS type,
           c.created_at, COALESCE(ev.events, 0) AS events, COALESCE(att.checked_in, 0) AS checked_in, ev.last_event,
           CASE WHEN ev.last_event IS NULL THEN 'none'
                WHEN ev.last_event >= today.d - ${QUIET_DAYS} THEN 'active'
                ELSE 'quiet' END AS state
      FROM churches c CROSS JOIN today
      LEFT JOIN ev ON ev.church_id = c.id
      LEFT JOIN att ON att.church_id = c.id
  )`;

const displayName = (row) => {
  const branch = String(row.branch_name || '').trim();
  return branch && branch.toLowerCase() !== 'main' && !row.church_name.toLowerCase().includes(branch.toLowerCase())
    ? `${row.church_name}, ${branch}`
    : row.church_name;
};

const mapOrg = (row) => ({
  id: row.id,
  name: displayName(row),
  email: row.email,
  type: TYPE_LABELS[row.type] || 'General event',
  typeKey: row.type,
  city: row.location,
  events: row.events,
  checkedIn: row.checked_in,
  lastEvent: row.last_event,
  joinedAt: row.created_at,
  state: row.state
});

const filters = (query) => {
  const tab = TABS.includes(query.tab) ? query.tab : 'all';
  const params = [];
  const where = [];
  if (tab !== 'all') {
    params.push(tab);
    where.push(`state = $${params.length}`);
  }
  if (query.type && Object.prototype.hasOwnProperty.call(TYPE_LABELS, query.type)) {
    params.push(query.type);
    where.push(`type = $${params.length}`);
  }
  const search = String(query.q || '').trim().slice(0, 120);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const i = params.length;
    where.push(`(church_name ILIKE $${i} OR branch_name ILIKE $${i} OR email ILIKE $${i} OR location ILIKE $${i})`);
  }
  return { tab, params, where: where.length ? `WHERE ${where.join(' AND ')}` : '' };
};

// Most used first: by people checked in, then events, then newest.
const ORDER = 'ORDER BY checked_in DESC, events DESC, created_at DESC';

// GET /api/admin/orgs?tab=all&type=&q=&page=1
const listOrgs = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { tab, params, where } = filters(req.query);
  try {
    const typeOnly = filters({ type: req.query.type, q: req.query.q });
    const [rows, counts, types] = await Promise.all([
      pool.query(`${STATS_SQL} SELECT *, COUNT(*) OVER()::int AS total FROM org ${where} ${ORDER} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params),
      // Tab counts follow the type and search filters, so the numbers match what you will see.
      pool.query(`${STATS_SQL} SELECT state, COUNT(*)::int AS n FROM org ${typeOnly.where} GROUP BY state`, typeOnly.params),
      pool.query(`SELECT DISTINCT COALESCE(organization_type, 'general') AS type FROM churches`)
    ]);
    const byState = Object.fromEntries(counts.rows.map((r) => [r.state, r.n]));
    return res.json({
      tab,
      page,
      pageSize: PAGE_SIZE,
      total: rows.rows[0]?.total || 0,
      orgs: rows.rows.map(mapOrg),
      counts: {
        all: Object.values(byState).reduce((a, b) => a + b, 0),
        active: byState.active || 0,
        quiet: byState.quiet || 0,
        none: byState.none || 0
      },
      types: types.rows
        .map((r) => ({ key: r.type, label: TYPE_LABELS[r.type] || 'General event' }))
        .filter((t, i, all) => all.findIndex((x) => x.label === t.label) === i)
        .sort((a, b) => a.label.localeCompare(b.label)),
      quietDays: QUIET_DAYS
    });
  } catch (error) {
    console.error('Admin orgs list failed:', error.message);
    return res.status(500).json({ error: 'Could not load organisations. Please try again.' });
  }
};

const safeRows = async (sql, params) => {
  try {
    return (await pool.query(sql, params)).rows;
  } catch (error) {
    console.warn('Admin org detail:', error.message);
    return null;
  }
};

// GET /api/admin/orgs/:id
const getOrg = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(404).json({ error: 'Organisation not found.' });
  try {
    const base = await pool.query(`${STATS_SQL} SELECT * FROM org WHERE id = $1`, [id]);
    if (!base.rows.length) return res.status(404).json({ error: 'Organisation not found.' });
    const row = base.rows[0];

    const [extra, verified, invite, lastSignIn, features, latest] = await Promise.all([
      safeRows(`SELECT
          (SELECT COUNT(*) FROM pre_event_rsvps r JOIN pre_events pe ON pe.id = r.pre_event_id WHERE pe.church_id = $1)::int AS rsvps,
          (SELECT COUNT(*) FROM attendees a JOIN programs p ON p.id = a.program_id
            WHERE p.church_id = $1 AND a.status = 'checked_in' AND a.first_timer = TRUE)::int AS first_timers`, [id]),
      safeRows('SELECT is_verified FROM churches WHERE id = $1', [id]),
      safeRows('SELECT accepted_at, invited_at FROM waitlist_leads WHERE accepted_church_id = $1 ORDER BY accepted_at DESC NULLS LAST LIMIT 1', [id]),
      safeRows('SELECT MAX(last_used_at) AS at FROM trusted_devices WHERE church_id = $1', [id]),
      safeRows(`SELECT
          BOOL_OR(p.tracking_mode = 'collect-data') AS guest_details,
          EXISTS (SELECT 1 FROM pre_events pe WHERE pe.church_id = $1) AS rsvp_pages,
          BOOL_OR(p.gifting_enabled) AS gifting,
          BOOL_OR(p.flyer_type = 'personalized') AS flyers,
          EXISTS (SELECT 1 FROM event_sponsors s JOIN programs sp ON sp.id = s.program_id WHERE sp.church_id = $1) AS sponsors,
          EXISTS (SELECT 1 FROM attendees a JOIN programs vp ON vp.id = a.program_id WHERE vp.church_id = $1 AND a.attendance_mode = 'virtual') AS virtual
        FROM programs p WHERE p.church_id = $1`, [id]),
      safeRows(`WITH now_local AS (SELECT (NOW() AT TIME ZONE 'Africa/Lagos') AS t)
        SELECT p.id, p.title, p.date, p.is_active,
          (p.date + p.start_time) <= now_local.t
            AND (p.date + p.end_time + CASE WHEN p.end_time < p.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END) >= now_local.t
            AND p.is_active AS live,
          (SELECT COUNT(*) FROM attendees a WHERE a.program_id = p.id AND a.status = 'checked_in')::int AS checked_in
        FROM programs p, now_local
        WHERE p.church_id = $1 AND p.date <= now_local.t::date
        ORDER BY p.date DESC, p.start_time DESC LIMIT 5`, [id])
    ]);

    const f = features && features[0];
    const featureNames = f ? [
      f.guest_details && 'Guest details',
      f.rsvp_pages && 'RSVP pages',
      f.gifting && 'gifting',
      f.flyers && 'flyers',
      f.sponsors && 'sponsors',
      f.virtual && 'virtual check-in'
    ].filter(Boolean) : null;

    return res.json({
      org: {
        ...mapOrg(row),
        rsvps: extra ? extra[0].rsvps : null,
        firstTimers: extra ? extra[0].first_timers : null,
        verified: verified ? Boolean(verified[0]?.is_verified) : null,
        cameFrom: invite && invite[0] ? { kind: 'waitlist', at: invite[0].accepted_at || invite[0].invited_at } : { kind: 'direct' },
        lastSignInAt: lastSignIn ? lastSignIn[0]?.at || null : null,
        features: featureNames,
        latestEvents: (latest || []).map((e) => ({ id: e.id, title: e.title, date: e.date, live: Boolean(e.live), checkedIn: e.checked_in }))
      }
    });
  } catch (error) {
    console.error('Admin org detail failed:', error.message);
    return res.status(500).json({ error: 'Could not load this organisation. Please try again.' });
  }
};

const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const STATE_WORDS = { active: 'Active', quiet: 'Quiet', none: 'No event yet' };

// GET /api/admin/orgs/export?tab=&type=&q=
const exportOrgs = async (req, res) => {
  const { tab, params, where } = filters(req.query);
  try {
    const result = await pool.query(`${STATS_SQL} SELECT * FROM org ${where} ${ORDER} LIMIT ${EXPORT_LIMIT}`, params);
    const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
    const lines = [
      ['Organisation', 'Account email', 'Type', 'Location', 'Events', 'People checked in', 'Last event', 'Joined', 'Status'].join(','),
      ...result.rows.map((r) => [
        displayName(r), r.email, TYPE_LABELS[r.type] || 'General event', r.location, r.events, r.checked_in,
        day(r.last_event), day(r.created_at), STATE_WORDS[r.state]
      ].map(csvCell).join(','))
    ];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported organisations', detail: `${result.rows.length} rows (${tab})` });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ingather-organisations-${tab}-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(`﻿${lines.join('\r\n')}`);
  } catch (error) {
    console.error('Admin orgs export failed:', error.message);
    return res.status(500).json({ error: 'Could not export. Please try again.' });
  }
};

module.exports = { listOrgs, getOrg, exportOrgs, displayName };
