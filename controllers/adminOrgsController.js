// Admin Organisations: every account on Ingather, with totals only.
// Never returns guest names, phone numbers, emails or answers.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { checkFreshCode, CODE_ERROR } = require('../utils/adminStepUp');
const { alertOrganiserSuspended } = require('../utils/adminEmails');
const { clearSuspensionCache } = require('../utils/suspension');
const { PLAN_LABELS } = require('../utils/billingPlans');
const { ticketsReady, mondayStart, loadEventMoney } = require('../utils/ticketSales');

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

const TABS = ['all', 'paid', 'selling', 'active', 'quiet', 'none', 'suspended'];
// What each tab keeps. The first three groups overlap (an active organiser can also be on a paid plan).
const TAB_SQL = {
  paid: 'on_paid_plan', selling: 'selling', suspended: 'suspended_at IS NOT NULL',
  active: "state = 'active'", quiet: "state = 'quiet'", none: "state = 'none' AND NOT has_page"
};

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
  -- The monthly plan running now. A renewal already paid for counts towards its end date.
  monthly AS (
    SELECT DISTINCT ON (now.church_id) now.church_id, now.plan, now.source,
           (SELECT MAX(later.ends_at) FROM billing_account_plans later WHERE later.church_id = now.church_id AND later.plan = now.plan) AS ends_at
      FROM billing_account_plans now WHERE now.starts_at <= NOW() AND now.ends_at > NOW()
     ORDER BY now.church_id, now.ends_at DESC
  ),
  -- Plans on events that are not over yet.
  per_event AS (
    SELECT b.church_id, COUNT(*)::int AS n, (ARRAY_AGG(b.plan ORDER BY b.guest_limit DESC, b.id))[1] AS plan,
           (ARRAY_AGG(b.source ORDER BY b.guest_limit DESC, b.id))[1] AS source, BOOL_OR(b.source = 'payment') AS any_paid,
           (ARRAY_AGG(pe.title ORDER BY b.guest_limit DESC, b.id))[1] AS title
      FROM billing_event_plans b JOIN pre_events pe ON pe.id = b.pre_event_id
     WHERE pe.event_date >= NOW() - INTERVAL '12 hours' GROUP BY b.church_id
  ),
  bought AS (SELECT church_id, SUM(amount)::int AS total FROM billing_payments WHERE status = 'paid' GROUP BY church_id),
  org AS (
    SELECT c.id, c.church_name, c.branch_name, c.email, c.location, COALESCE(c.organization_type, 'general') AS type,
           c.created_at, COALESCE(ev.events, 0) AS events, COALESCE(att.checked_in, 0) AS checked_in, ev.last_event,
           CASE WHEN ev.last_event IS NULL THEN 'none'
                WHEN ev.last_event >= today.d - ${QUIET_DAYS} THEN 'active'
                ELSE 'quiet' END AS state,
           -- Read through jsonb so this keeps working before the suspension columns exist.
           (to_jsonb(c)->>'suspended_at')::timestamptz AS suspended_at, to_jsonb(c)->>'suspended_reason' AS suspended_reason,
           c.parent_church_id,
           EXISTS (SELECT 1 FROM pre_events own WHERE own.church_id = c.id) AS has_page,
           monthly.plan AS month_plan, monthly.ends_at AS month_ends, monthly.source AS month_source,
           per_event.plan AS event_plan, per_event.n AS event_plans, per_event.title AS event_plan_title, per_event.source AS event_source,
           (COALESCE(monthly.source = 'payment', FALSE) OR COALESCE(per_event.any_paid, FALSE)) AS on_paid_plan,
           COALESCE(bought.total, 0) AS plans_paid,
           __TICKETS__
      FROM churches c CROSS JOIN today
      LEFT JOIN monthly ON monthly.church_id = c.id
      LEFT JOIN per_event ON per_event.church_id = c.id
      LEFT JOIN bought ON bought.church_id = c.id
      LEFT JOIN ev ON ev.church_id = c.id
      LEFT JOIN att ON att.church_id = c.id
      __TICKETS_JOIN__
  )`;

// Ticket columns only once the ticket tables exist.
const statsSql = async () => {
  const ready = await ticketsReady();
  return STATS_SQL
    .replace('__TICKETS__', ready
      ? `EXISTS (SELECT 1 FROM ticket_settings ts JOIN pre_events sp ON sp.id = ts.pre_event_id
              WHERE sp.church_id = c.id AND ts.selling AND sp.event_date >= NOW() - INTERVAL '12 hours') AS selling,
           COALESCE(tix.guests_paid, 0) AS guests_paid, COALESCE(tix.fees, 0) AS ticket_fees`
      : 'FALSE AS selling, 0 AS guests_paid, 0 AS ticket_fees')
    .replace('__TICKETS_JOIN__', ready
      ? `LEFT JOIN (SELECT o.church_id, SUM(i.organiser_share + i.fee)::int AS guests_paid, SUM(i.fee)::int AS fees
           FROM ticket_orders o JOIN ticket_items i ON i.order_id = o.id WHERE o.status = 'paid' AND o.total > 0 GROUP BY o.church_id) tix ON tix.church_id = c.id`
      : '');
};

const displayName = (row) => {
  const branch = String(row.branch_name || '').trim();
  return branch && branch.toLowerCase() !== 'main' && !row.church_name.toLowerCase().includes(branch.toLowerCase())
    ? `${row.church_name}, ${branch}`
    : row.church_name;
};

// The plan in a few words, with a second line. `soon` = ends within 7 days.
const planOf = (row) => {
  if (row.month_plan) {
    return {
      label: PLAN_LABELS[row.month_plan], endsAt: row.month_ends, gift: row.month_source === 'admin', events: 0,
      soon: new Date(row.month_ends).getTime() < Date.now() + 7 * 86400000
    };
  }
  if (row.event_plan) return { label: PLAN_LABELS[row.event_plan], events: row.event_plans, eventTitle: row.event_plan_title, gift: row.event_source === 'admin' };
  if (row.parent_church_id) return { label: 'City page', viaHq: true, events: 0 };
  return { label: PLAN_LABELS.free, free: true, events: 0 };
};

// Money is for owners only.
const mapOrg = (row, showMoney = false) => ({
  plan: planOf(row),
  hasPage: row.has_page === true,
  suspended: Boolean(row.suspended_at),
  money: showMoney ? { plansPaid: Number(row.plans_paid), guestsPaid: Number(row.guests_paid), ticketFees: Number(row.ticket_fees), earned: Number(row.plans_paid) + Number(row.ticket_fees) } : null,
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
    where.push(TAB_SQL[tab]);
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
  const owner = req.admin.role === 'owner';
  try {
    const sql = await statsSql();
    const typeOnly = filters({ type: req.query.type, q: req.query.q });
    const [rows, counts, types] = await Promise.all([
      pool.query(`${sql} SELECT *, COUNT(*) OVER()::int AS total FROM org ${where} ${ORDER} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params),
      // Tab counts follow the type and search filters, so the numbers match what you will see.
      pool.query(`${sql} SELECT COUNT(*)::int AS all, ${Object.entries(TAB_SQL).map(([key, test]) => `COUNT(*) FILTER (WHERE ${test})::int AS ${key}`).join(', ')} FROM org ${typeOnly.where}`, typeOnly.params),
      pool.query(`SELECT DISTINCT COALESCE(organization_type, 'general') AS type FROM churches`)
    ]);
    return res.json({
      tab,
      page,
      pageSize: PAGE_SIZE,
      total: rows.rows[0]?.total || 0,
      orgs: rows.rows.map((row) => mapOrg(row, owner)),
      counts: counts.rows[0],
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

// An organiser's ticket money: everything sold so far, and what is ready to pay now.
const ticketMoney = async (churchId) => {
  if (!(await ticketsReady())) return null;
  const [all, ready, bank] = await Promise.all([
    loadEventMoney(pool, { salesBefore: new Date(Date.now() + 60000), churchId }),
    loadEventMoney(pool, { salesBefore: mondayStart(), churchId }),
    safeRows('SELECT bank_name, account_number FROM ticket_bank_accounts WHERE church_id = $1', [churchId])
  ]);
  if (!all.length) return null;
  const sum = (list, key) => list.reduce((total, event) => total + event[key], 0);
  const theirs = sum(all, 'earned');
  const paid = sum(all, 'paid');
  const payNow = Math.max(0, sum(ready, 'due'));
  return {
    guestsPaid: sum(all, 'guestsPaid'), fees: sum(all, 'feesBefore'), refunds: sum(all, 'refunded'), theirs, paid, payNow,
    later: theirs - paid - payNow,
    bank: bank?.[0] ? { bankName: bank[0].bank_name, accountEnding: bank[0].account_number.slice(-4) } : null
  };
};

// GET /api/admin/orgs/:id
const getOrg = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(404).json({ error: 'Organisation not found.' });
  try {
    const base = await pool.query(`${await statsSql()} SELECT * FROM org WHERE id = $1`, [id]);
    if (!base.rows.length) return res.status(404).json({ error: 'Organisation not found.' });
    const row = base.rows[0];
    const owner = req.admin.role === 'owner';
    const tickets = owner ? await ticketMoney(id) : null;
    const suspension = row.suspended_at ? (await safeRows('SELECT suspended_at, suspended_reason, suspended_note, suspended_by FROM churches WHERE id = $1', [id]))?.[0] : null;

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
        ...mapOrg(row, owner),
        tickets,
        suspension: suspension ? {
          at: suspension.suspended_at, reason: suspension.suspended_reason,
          note: owner ? suspension.suspended_note : null, by: suspension.suspended_by
        } : null,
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
  const owner = req.admin.role === 'owner';
  try {
    const result = await pool.query(`${await statsSql()} SELECT * FROM org ${where} ${ORDER} LIMIT ${EXPORT_LIMIT}`, params);
    const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
    const lines = [
      ['Organisation', 'Account email', 'Type', 'Location', 'Events', 'People checked in', 'Last event', 'Joined', 'Status', 'Plan', 'Plan ends', ...(owner ? ['Guests paid (NGN)', 'Ingather earned (NGN)'] : [])].join(','),
      ...result.rows.map((r) => [
        displayName(r), r.email, TYPE_LABELS[r.type] || 'General event', r.location, r.events, r.checked_in,
        day(r.last_event), day(r.created_at), r.suspended_at ? 'Suspended' : r.state === 'none' && r.has_page ? 'Page made' : STATE_WORDS[r.state], planOf(r).label, day(r.month_ends),
        ...(owner ? [r.guests_paid, Number(r.plans_paid) + Number(r.ticket_fees)] : [])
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

// ---------- Suspending ----------
const SUSPEND_REASONS = {
  fake: 'Fake or misleading event', scam: 'Scam reported by a guest', brand: 'Pretending to be another brand', abuse: 'Abuse or spam', other: 'Something else'
};

// POST /api/admin/orgs/:id/suspend { reason, note, code }   and   POST /api/admin/orgs/:id/unsuspend { code }
const setSuspended = (suspend) => async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const note = String(req.body?.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const reason = SUSPEND_REASONS[req.body?.reason];
  if (!Number.isInteger(id) || id < 1) return res.status(404).json({ error: 'Organisation not found.' });
  if (suspend && !reason) return res.status(400).json({ error: 'Choose a reason.' });
  try {
    const org = (await pool.query('SELECT id, church_name, branch_name, email, suspended_at FROM churches WHERE id = $1', [id])).rows[0];
    if (!org) return res.status(404).json({ error: 'Organisation not found.' });
    const name = displayName(org);
    if (suspend === Boolean(org.suspended_at)) return res.status(409).json({ error: suspend ? `${name} is already suspended.` : `${name} is not suspended.` });
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `${suspend ? 'Suspending' : 'Allowing back'} ${name}` }))) return res.status(401).json(CODE_ERROR);
    await pool.query(
      'UPDATE churches SET suspended_at = $2, suspended_reason = $3, suspended_note = $4, suspended_by = $5 WHERE id = $1',
      [id, suspend ? new Date() : null, suspend ? reason : null, suspend ? note || null : null, suspend ? String(req.admin.name || '').slice(0, 120) : null]
    );
    clearSuspensionCache();
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: suspend ? 'Suspended an organiser' : 'Lifted a suspension', detail: `${name} (${org.email})${suspend ? `: ${reason}${note ? `. ${note}` : ''}` : ''}` });
    alertOrganiserSuspended({ name, email: org.email, reason, by: req.admin.name, lifted: !suspend });
    return res.json({ suspended: suspend });
  } catch (error) {
    if (error.code === '42703') return res.status(503).json({ error: 'Run the admin update SQL file in Supabase first.' });
    console.error('Admin suspend failed:', error.message);
    return res.status(500).json({ error: 'Could not save this. Nothing changed. Please try again.' });
  }
};

module.exports = { listOrgs, getOrg, exportOrgs, displayName, statsSql, suspendOrg: setSuspended(true), unsuspendOrg: setSuspended(false) };
