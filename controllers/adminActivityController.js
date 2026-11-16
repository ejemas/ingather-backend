// Admin Activity log: everything people did in the admin dashboard. Owner only, read only.
// Rows cannot be edited or deleted (a database trigger stops it); only rows older than 2 years may be cleared.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { describeDevice } = require('../utils/deviceCheck');

const PAGE_SIZE = 50;
const EXPORT_LIMIT = 20000;

// Tab on the page -> kind in the database
const TABS = { all: null, signin: 'signin', change: 'change', failed: 'failed' };
// Range on the page -> how far back
const RANGES = { today: null, '7d': '7 days', '30d': '30 days', '90d': '90 days', all: '2 years' };

const rangeSql = (range, params) => {
  if (range === 'today') {
    return `l.created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')`;
  }
  params.push(RANGES[range]);
  return `l.created_at >= NOW() - $${params.length}::interval`;
};

// Filters shared by the list, the tab counts and the export. The tab is left out for counts.
const filters = (query, { withTab = true } = {}) => {
  const tab = Object.prototype.hasOwnProperty.call(TABS, query.tab) ? query.tab : 'all';
  const range = Object.prototype.hasOwnProperty.call(RANGES, query.range) ? query.range : '7d';
  const params = [];
  const where = [rangeSql(range, params)];
  const q = String(query.q || '').trim().slice(0, 80);
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const p = `$${params.length}`;
    where.push(`(l.admin_name ILIKE ${p} OR l.admin_email ILIKE ${p} OR l.action ILIKE ${p} OR l.detail ILIKE ${p} OR l.ip ILIKE ${p})`);
  }
  if (withTab && TABS[tab]) {
    params.push(TABS[tab]);
    where.push(`l.kind = $${params.length}`);
  }
  return { tab, range, q, params, where: `WHERE ${where.join(' AND ')}` };
};

// "Signed in" + "With authenticator app" reads as one sentence; anything else is "Action: detail".
const whatHappened = (row) => {
  const action = row.action || '';
  const detail = (row.detail || '').trim();
  if (!detail) return action;
  if (/^with /i.test(detail)) return `${action} ${detail.charAt(0).toLowerCase()}${detail.slice(1)}`;
  const tries = /^Wrong try (\d+ of \d+)$/.exec(detail);
  if (tries) return `${action} (try ${tries[1]})`;
  return `${action}: ${detail}`;
};

// The small label in front of each line.
const tagFor = (row) => {
  if (row.kind === 'signin') return 'signin';
  if (row.kind === 'failed') return 'failed';
  if (/^Exported/.test(row.action)) return 'export';
  if (/^(Sent|Replied|Invited|Resent)/.test(row.action)) return 'sent';
  return 'change';
};

const cleanIp = (ip) => (ip ? String(ip).replace(/^::ffff:/, '') : '');

const mapRow = (row) => ({
  id: String(row.id),
  at: row.created_at,
  kind: row.kind,
  tag: tagFor(row),
  who: row.admin_id ? (row.admin_name || row.admin_email || 'Removed person') : 'Unknown',
  whoEmail: row.admin_email || '',
  whoId: row.admin_id,
  whoRole: row.role || null,
  what: whatHappened(row),
  device: row.user_agent ? describeDevice(row.user_agent) : '',
  ip: cleanIp(row.ip)
});

const SELECT = `SELECT l.id, l.admin_id, l.admin_name, l.admin_email, l.kind, l.action, l.detail, l.ip, l.user_agent, l.created_at, u.role
                  FROM admin_activity_log l
                  LEFT JOIN admin_users u ON u.id = l.admin_id`;

// GET /api/admin/activity?tab=all|signin|change|failed&range=today|7d|30d|90d|all&q=&page=1
const listActivity = async (req, res) => {
  const f = filters(req.query);
  const c = filters(req.query, { withTab: false });
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  try {
    const [rows, counts] = await Promise.all([
      pool.query(`${SELECT} ${f.where} ORDER BY l.created_at DESC, l.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, f.params),
      pool.query(`SELECT l.kind, COUNT(*)::int AS n FROM admin_activity_log l ${c.where} GROUP BY l.kind`, c.params)
    ]);
    const byKind = Object.fromEntries(counts.rows.map((r) => [r.kind, r.n]));
    const all = Object.values(byKind).reduce((a, b) => a + b, 0);
    const countFor = { all, signin: byKind.signin || 0, change: byKind.change || 0, failed: byKind.failed || 0 };
    return res.json({
      tab: f.tab,
      range: f.range,
      page,
      pageSize: PAGE_SIZE,
      total: countFor[f.tab],
      counts: countFor,
      entries: rows.rows.map(mapRow)
    });
  } catch (error) {
    console.error('Admin activity list failed:', error.message);
    return res.status(500).json({ error: 'Could not load the activity log. Please try again.' });
  }
};

const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const TAG_WORDS = { signin: 'Sign-in', failed: 'Failed', export: 'Export', sent: 'Sent', change: 'Change' };
const RANGE_WORDS = { today: 'today', '7d': 'last 7 days', '30d': 'last 30 days', '90d': 'last 90 days', all: 'everything' };

// GET /api/admin/activity/export?tab=&range=&q=
const exportActivity = async (req, res) => {
  const f = filters(req.query);
  try {
    const result = await pool.query(
      `SELECT x.*, to_char(x.created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD HH24:MI:SS') AS lagos_time
         FROM (${SELECT} ${f.where} ORDER BY l.created_at DESC, l.id DESC LIMIT ${EXPORT_LIMIT}) x`,
      f.params
    );
    const lines = [
      ['When (Lagos time)', 'Who', 'Email', 'Type', 'What happened', 'Device', 'IP address'].join(','),
      ...result.rows.map((r) => {
        const m = mapRow(r);
        return [r.lagos_time, m.who, m.whoEmail, TAG_WORDS[m.tag], m.what, m.device, m.ip].map(csvCell).join(',');
      })
    ];
    await logAdminActivity({
      req,
      admin: req.admin,
      kind: 'change',
      action: 'Exported the activity log',
      detail: `${result.rows.length} rows (${RANGE_WORDS[f.range]}${f.tab !== 'all' ? `, ${TAG_WORDS[f.tab] || f.tab}` : ''}${f.q ? `, search "${f.q.slice(0, 40)}"` : ''})`
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ingather-admin-activity-${f.range}-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(`﻿${lines.join('\r\n')}`);
  } catch (error) {
    console.error('Admin activity export failed:', error.message);
    return res.status(500).json({ error: 'Could not export. Please try again.' });
  }
};

module.exports = { listActivity, exportActivity, whatHappened, tagFor };
