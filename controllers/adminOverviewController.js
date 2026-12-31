// Admin Overview: totals across all organisations. Read-only, and never returns guest details
// (no guest names, emails or phone numbers). Results are kept for 5 minutes so opening
// the dashboard many times does not add load to the live database.
const pool = require('../config/database');
const { ticketsReady, mondayStart, loadEventMoney, refundDueBy } = require('../utils/ticketSales');
const { suspendedIds } = require('../utils/suspension');
const { PLAN_LABELS } = require('../utils/billingPlans');

const CACHE_MS = 5 * 60 * 1000;
const RANGES = { '7d': 7, '30d': 30, '90d': 90, all: null };
const cache = new Map();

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

// A failing query (for example a table that is not there yet) shows as "no data"
// instead of breaking the whole page.
const safe = async (label, sql, params = []) => {
  try {
    const result = await pool.query(sql, params);
    return result.rows;
  } catch (error) {
    console.warn(`Admin overview (${label}):`, error.message);
    return null;
  }
};

const n = (rows, key = 'n') => (rows && rows[0] && rows[0][key] != null ? Number(rows[0][key]) : null);

const sinceFor = (days) => (days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null);

const titleCase = (text) => text.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());

// Organisation locations are free text ("Lekki, Lagos", "Wuse 2, Abuja FCT", "Lagos, Nigeria").
// A known city anywhere in the text wins ("Ikeja, Lagos State" is Lagos). Otherwise use the
// last part that is not the country or a state, and drop words like "FCT".
const KNOWN_CITIES = [
  'Lagos', 'Abuja', 'Ibadan', 'Port Harcourt', 'Enugu', 'Kano', 'Benin City', 'Kaduna', 'Jos', 'Ilorin',
  'Abeokuta', 'Owerri', 'Uyo', 'Calabar', 'Warri', 'Akure', 'Onitsha', 'Asaba', 'Osogbo', 'Ado-Ekiti',
  'Makurdi', 'Lokoja', 'Yola', 'Maiduguri', 'Sokoto', 'Ile-Ife', 'Ogbomosho', 'Nsukka', 'Aba', 'Umuahia',
  'Accra', 'Kumasi', 'Nairobi', 'London'
];
const cityFromLocation = (location) => {
  const text = String(location || '');
  const lower = text.toLowerCase();
  let best = null;
  for (const city of KNOWN_CITIES) {
    const match = new RegExp(`(^|[^a-z])${city.toLowerCase().replace('-', '[- ]?')}([^a-z]|$)`).exec(lower);
    if (match && (!best || match.index < best.at)) best = { city, at: match.index };
  }
  if (best) return best.city;

  const parts = text
    .split(/[,/|]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !/^(nigeria|ng|ghana|kenya)$/i.test(part));
  if (!parts.length) return null;
  if (parts.length > 1 && /\bstate\b/i.test(parts[parts.length - 1])) parts.pop();
  const last = parts[parts.length - 1]
    .replace(/\b(state|fct|city|metropolis)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!last || /^\d+$/.test(last)) return null;
  return titleCase(last).slice(0, 40);
};

// "Live now" uses Nigeria time, the same clock organisers set their events in.
const LIVE_PROGRAMS_SQL = `
  WITH now_local AS (SELECT (NOW() AT TIME ZONE 'Africa/Lagos') AS t)
  SELECT p.id, c.church_name
    FROM programs p
    JOIN churches c ON c.id = p.church_id, now_local
   WHERE p.is_active = TRUE
     AND p.date BETWEEN (now_local.t::date - 1) AND now_local.t::date
     AND (p.date + p.start_time) <= now_local.t
     AND (p.date + p.end_time + CASE WHEN p.end_time < p.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END) >= now_local.t
   ORDER BY p.date + p.start_time`;

// How far organisers get after signing up. City pages belong to their HQ, so they are not counted.
const signupFunnel = async () => {
  const sold = (await ticketsReady())
    ? "OR EXISTS (SELECT 1 FROM ticket_orders o WHERE o.church_id = c.id AND o.status = 'paid' AND o.total > 0)" : '';
  return safe('signupFunnel', `SELECT COUNT(*)::int AS signed_up,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM programs p WHERE p.church_id = c.id) OR EXISTS (SELECT 1 FROM pre_events pe WHERE pe.church_id = c.id))::int AS made_event,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM pre_events pe JOIN pre_event_rsvps r ON r.pre_event_id = pe.id WHERE pe.church_id = c.id))::int AS got_rsvps,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM billing_payments b WHERE b.church_id = c.id AND b.status = 'paid') ${sold})::int AS paid
    FROM churches c WHERE c.parent_church_id IS NULL`);
};

const buildOverview = async (rangeKey) => {
  const days = RANGES[rangeKey];
  const since = sinceFor(days);
  const sinceParam = since ? since.toISOString() : null;

  const [
    checkins, orgs, events, rsvps, waitlist, qr, flyers,
    growth, funnel, topOrgs, types, locations, features, live, activity, signups
  ] = await Promise.all([
    safe('checkins', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND checked_in_at >= $1::timestamptz)::bigint AS d,
        MIN(checked_in_at) AS first
      FROM attendees WHERE status = 'checked_in'`, [sinceParam]),
    safe('orgs', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND created_at >= $1::timestamptz)::bigint AS d,
        MIN(created_at) AS first
      FROM churches`, [sinceParam]),
    safe('events', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND date >= $1::date)::bigint AS d,
        MIN(date)::timestamp AS first
      FROM programs WHERE date <= (NOW() AT TIME ZONE 'Africa/Lagos')::date`, [sinceParam]),
    safe('rsvps', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND created_at >= $1::timestamptz)::bigint AS d,
        MIN(created_at) AS first
      FROM pre_event_rsvps`, [sinceParam]),
    safe('waitlist', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND created_at >= $1::timestamptz)::bigint AS d,
        COUNT(*) FILTER (WHERE status = 'pending')::bigint AS waiting,
        MIN(created_at) AS first
      FROM waitlist_leads`, [sinceParam]),
    safe('qr', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND sent_at >= $1::timestamptz)::bigint AS d,
        MIN(sent_at) AS first
      FROM rsvp_qr_email_sends WHERE status = 'sent'`, [sinceParam]),
    // Each guest who checks in at a personal-flyer event gets their own flyer.
    safe('flyers', `SELECT COUNT(*)::bigint AS n,
        COUNT(*) FILTER (WHERE $1::timestamptz IS NOT NULL AND a.checked_in_at >= $1::timestamptz)::bigint AS d,
        MIN(a.checked_in_at) AS first
      FROM attendees a JOIN programs p ON p.id = a.program_id
      WHERE p.flyer_type = 'personalized' AND a.status = 'checked_in'`, [sinceParam]),

    safe('growth', `WITH months AS (
        SELECT generate_series(date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos') - INTERVAL '11 months',
                               date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos'), INTERVAL '1 month') AS m
      )
      SELECT to_char(m, 'Mon') AS label,
        (SELECT COUNT(*) FROM attendees a WHERE a.status = 'checked_in' AND a.checked_in_at >= m AND a.checked_in_at < m + INTERVAL '1 month')::int AS checkins,
        (SELECT COUNT(*) FROM churches c WHERE c.created_at >= m AND c.created_at < m + INTERVAL '1 month')::int AS orgs,
        (SELECT COUNT(*) FROM pre_event_rsvps r WHERE r.created_at >= m AND r.created_at < m + INTERVAL '1 month')::int AS rsvps
      FROM months ORDER BY m`),

    safe('funnel', `SELECT
        COUNT(*)::int AS joined,
        COUNT(*) FILTER (WHERE invited_at IS NOT NULL OR status IN ('invited', 'accepted'))::int AS invited,
        COUNT(*) FILTER (WHERE accepted_church_id IS NOT NULL)::int AS signed_up,
        COUNT(*) FILTER (WHERE accepted_church_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM programs p WHERE p.church_id = w.accepted_church_id))::int AS ran_one,
        COUNT(*) FILTER (WHERE accepted_church_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM programs p WHERE p.church_id = w.accepted_church_id
             AND p.date >= (NOW() AT TIME ZONE 'Africa/Lagos')::date - 30
             AND p.date <= (NOW() AT TIME ZONE 'Africa/Lagos')::date))::int AS ran_recent
      FROM waitlist_leads w`),

    safe('topOrgs', `SELECT c.id, c.church_name, c.branch_name, c.organization_type, c.location,
        COUNT(a.id)::int AS checkins,
        COUNT(DISTINCT p.id)::int AS events
      FROM churches c
      JOIN programs p ON p.church_id = c.id
      JOIN attendees a ON a.program_id = p.id AND a.status = 'checked_in'
       AND ($1::timestamptz IS NULL OR a.checked_in_at >= $1::timestamptz)
      GROUP BY c.id
      ORDER BY checkins DESC
      LIMIT 5`, [sinceParam]),

    safe('types', `SELECT COALESCE(organization_type, 'general') AS type, COUNT(*)::int AS n
      FROM churches GROUP BY 1 ORDER BY n DESC`),

    safe('locations', `SELECT location, COUNT(*)::int AS n FROM churches GROUP BY location`),

    safe('features', `WITH ev AS (
        SELECT p.* FROM programs p
         WHERE p.date <= (NOW() AT TIME ZONE 'Africa/Lagos')::date
           AND ($1::timestamptz IS NULL OR p.date >= $1::date)
      )
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE tracking_mode = 'collect-data')::int AS collect,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM pre_events pe WHERE pe.program_id = ev.id))::int AS rsvp_linked,
        (SELECT COUNT(*) FROM pre_events pe WHERE $1::timestamptz IS NULL OR pe.created_at >= $1::timestamptz)::int AS rsvp_pages,
        COUNT(*) FILTER (WHERE flyer_type = 'personalized')::int AS flyer,
        COUNT(*) FILTER (WHERE gifting_enabled)::int AS gifting,
        COALESCE(SUM(winners_selected) FILTER (WHERE gifting_enabled), 0)::int AS winners,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM event_sponsors s WHERE s.program_id = ev.id))::int AS sponsors,
        (SELECT COUNT(*) FROM sponsor_click_events k WHERE $1::timestamptz IS NULL OR k.clicked_at >= $1::timestamptz)::int AS clicks,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM attendees a WHERE a.program_id = ev.id AND a.attendance_mode = 'virtual'))::int AS virtual_events,
        (SELECT COUNT(*) FROM attendees a WHERE a.attendance_mode = 'virtual' AND a.status = 'checked_in'
           AND ($1::timestamptz IS NULL OR a.checked_in_at >= $1::timestamptz))::int AS virtual_checkins
      FROM ev`, [sinceParam]),

    safe('live', `WITH live AS (${LIVE_PROGRAMS_SQL})
      SELECT (SELECT COUNT(*) FROM live)::int AS n,
        (SELECT COALESCE(json_agg(DISTINCT church_name), '[]'::json) FROM live) AS names,
        (SELECT COUNT(*) FROM attendees a WHERE a.status = 'checked_in' AND a.program_id IN (SELECT id FROM live))::int AS checked_in`),

    Promise.all([
      safe('activity.help', `SELECT 'help' AS kind, h.created_at AS at, c.church_name AS org, h.is_urgent AS urgent
        FROM help_tickets h JOIN churches c ON c.id = h.church_id ORDER BY h.created_at DESC LIMIT 6`),
      safe('activity.orgs', `SELECT 'org' AS kind, c.created_at AS at, c.church_name AS org,
          EXISTS (SELECT 1 FROM waitlist_leads w WHERE w.accepted_church_id = c.id) AS invited
        FROM churches c ORDER BY c.created_at DESC LIMIT 6`),
      safe('activity.waitlist', `SELECT 'waitlist' AS kind, created_at AS at, first_name, last_name, event_size, upcoming_event_at
        FROM waitlist_leads ORDER BY created_at DESC LIMIT 6`),
      safe('activity.started', `SELECT 'started' AS kind,
          ((p.date + p.start_time) AT TIME ZONE 'Africa/Lagos') AS at, p.title, c.church_name AS org
        FROM programs p JOIN churches c ON c.id = p.church_id
        WHERE (p.date + p.start_time) <= (NOW() AT TIME ZONE 'Africa/Lagos')
        ORDER BY p.date DESC, p.start_time DESC LIMIT 6`),
      safe('activity.ended', `SELECT 'ended' AS kind,
          ((p.date + p.end_time + CASE WHEN p.end_time < p.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END) AT TIME ZONE 'Africa/Lagos') AS at,
          p.title, c.church_name AS org,
          (SELECT COUNT(*) FROM attendees a WHERE a.program_id = p.id AND a.status = 'checked_in')::int AS checked_in
        FROM programs p JOIN churches c ON c.id = p.church_id
        WHERE (p.date + p.end_time + CASE WHEN p.end_time < p.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END) <= (NOW() AT TIME ZONE 'Africa/Lagos')
          AND p.date >= (NOW() AT TIME ZONE 'Africa/Lagos')::date - 14
        ORDER BY p.date DESC, p.end_time DESC LIMIT 6`)
    ]),
    signupFunnel()
  ]);

  const kpi = (rows, extra = {}) => (rows ? {
    total: n(rows),
    inRange: days ? n(rows, 'd') : null,
    since: rows[0]?.first || null,
    ...extra
  } : null);

  const totalOrgs = n(orgs) || 0;
  const cityCounts = new Map();
  for (const row of locations || []) {
    const city = cityFromLocation(row.location);
    if (city) cityCounts.set(city, (cityCounts.get(city) || 0) + row.n);
  }

  const f = features && features[0];
  const share = (count) => (f && f.total ? Math.round((count / f.total) * 100) : 0);

  const sizeWords = { '1-50': 'under 50', '50-200': '50 to 200', '200-500': '200 to 500', '500+': 'over 500' };
  const [help, newOrgs, newLeads, started, ended] = activity;
  const items = [
    ...(help || []).map((r) => ({ kind: 'help', at: r.at, text: `${r.org} sent ${r.urgent ? 'an urgent' : 'a'} help ticket`, tone: 'red' })),
    ...(newOrgs || []).map((r) => ({ kind: 'orgs', at: r.at, text: `${r.org} signed up${r.invited ? ' from an invite' : ''}`, tone: 'blue' })),
    ...(newLeads || []).map((r) => ({
      kind: 'waitlist',
      at: r.at,
      text: `${r.first_name} ${String(r.last_name || '').slice(0, 1)}. joined the waitlist, event of ${sizeWords[r.event_size] || r.event_size}`,
      tone: 'amber'
    })),
    ...(started || []).map((r) => ({ kind: 'events', at: r.at, text: `${r.title}, ${r.org} went live`, tone: 'teal' })),
    ...(ended || []).map((r) => ({ kind: 'events', at: r.at, text: `${r.title} ended with ${Number(r.checked_in).toLocaleString('en-US')} checked in`, tone: 'teal' }))
  ]
    .filter((item) => item.at && new Date(item.at).getTime() <= Date.now())
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 8);

  return {
    range: rangeKey,
    updatedAt: new Date().toISOString(),
    live: live ? {
      count: n(live) || 0,
      names: (live[0]?.names || []).slice(0, 3),
      checkedIn: n(live, 'checked_in') || 0
    } : null,
    kpis: {
      checkins: kpi(checkins),
      orgs: kpi(orgs),
      events: kpi(events),
      rsvps: kpi(rsvps),
      waitlist: kpi(waitlist, { waiting: n(waitlist, 'waiting') }),
      qr: kpi(qr),
      // Ingather does not keep a count of every email sent yet.
      emails: null,
      flyers: kpi(flyers)
    },
    growth: growth ? growth.map((row) => ({ label: row.label, checkins: row.checkins, orgs: row.orgs, rsvps: row.rsvps })) : null,
    funnel: funnel ? {
      joined: funnel[0].joined,
      invited: funnel[0].invited,
      signedUp: funnel[0].signed_up,
      ranOne: funnel[0].ran_one,
      ranRecent: funnel[0].ran_recent
    } : null,
    signupFunnel: signups ? {
      signedUp: signups[0].signed_up, madeEvent: signups[0].made_event, gotRsvps: signups[0].got_rsvps, paid: signups[0].paid
    } : null,
    topOrgs: topOrgs ? topOrgs.map((row) => ({
      name: [row.church_name, row.branch_name].filter((part) => part && part.trim() && part.trim().toLowerCase() !== 'main').join(', '),
      type: TYPE_LABELS[row.organization_type] || 'General event',
      city: cityFromLocation(row.location),
      checkins: row.checkins,
      events: row.events
    })) : null,
    types: types ? types.map((row) => ({ name: TYPE_LABELS[row.type] || 'Other', count: row.n })) : null,
    totalOrgs,
    cities: locations ? [...cityCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count })) : null,
    features: f ? {
      total: f.total,
      list: [
        { name: 'Collect guest details', pct: share(f.collect), note: 'The rest count heads only' },
        { name: 'Pre-registration page', pct: share(f.rsvp_linked), note: `${f.rsvp_pages.toLocaleString('en-US')} RSVP pages made` },
        { name: 'Personalised flyer', pct: share(f.flyer), note: `${f.flyer.toLocaleString('en-US')} events` },
        { name: 'Gifting', pct: share(f.gifting), note: `${f.winners.toLocaleString('en-US')} winners picked` },
        { name: 'Sponsors', pct: share(f.sponsors), note: `${f.clicks.toLocaleString('en-US')} sponsor clicks` },
        { name: 'Virtual check-in', pct: share(f.virtual_events), note: `${f.virtual_checkins.toLocaleString('en-US')} virtual check-ins` }
      ]
    } : null,
    activity: items
  };
};

// GET /api/admin/overview?range=30d
const getOverview = async (req, res) => {
  const rangeKey = Object.prototype.hasOwnProperty.call(RANGES, req.query.range) ? req.query.range : '30d';
  const cached = cache.get(rangeKey);
  if (cached && cached.expires > Date.now() && req.query.fresh !== '1') {
    return res.json(cached.data);
  }
  try {
    const data = await buildOverview(rangeKey);
    cache.set(rangeKey, { data, expires: Date.now() + CACHE_MS });
    return res.json(data);
  } catch (error) {
    console.error('Admin overview failed:', error.message);
    return res.status(500).json({ error: 'Could not load the numbers. Please try again.' });
  }
};

// Plan payments Nomba has not confirmed yet. The first 15 minutes are left out: people are still paying.
const WAITING_SQL = "b.status = 'pending' AND b.created_at > NOW() - INTERVAL '48 hours' AND b.created_at < NOW() - INTERVAL '15 minutes'";

// What each organiser is owed for sales up to last Sunday night. Suspended organisers are held back.
const organisersToPay = async () => {
  const suspended = await suspendedIds();
  const totals = new Map();
  (await loadEventMoney(pool, { salesBefore: mondayStart() })).forEach((event) => {
    if (!suspended.has(event.churchId)) totals.set(event.churchId, (totals.get(event.churchId) || 0) + event.due);
  });
  return [...totals.values()].filter((due) => due > 0);
};

// GET /api/admin/overview/money?range=30d  (owners only): what Ingather earned, and what needs doing today.
const getMoney = async (req, res) => {
  const rangeKey = Object.prototype.hasOwnProperty.call(RANGES, req.query.range) ? req.query.range : '30d';
  const since = sinceFor(RANGES[rangeKey]);
  const from = since ? since.toISOString() : null;
  try {
    const ready = await ticketsReady();
    const [plans, onPlan, ending, waiting, tickets, refunds, changes, due] = await Promise.all([
      pool.query(`SELECT plan, SUM(amount)::int AS total, COUNT(*)::int AS n FROM billing_payments
                   WHERE status = 'paid' AND ($1::timestamptz IS NULL OR paid_at >= $1::timestamptz) GROUP BY plan`, [from]),
      pool.query(`SELECT (SELECT COUNT(DISTINCT church_id) FROM billing_account_plans WHERE starts_at <= NOW() AND ends_at > NOW() AND source = 'payment')::int AS monthly,
                         (SELECT COUNT(DISTINCT b.church_id) FROM billing_event_plans b JOIN pre_events pe ON pe.id = b.pre_event_id
                           WHERE b.source = 'payment' AND pe.event_date >= NOW() - INTERVAL '12 hours'
                             AND NOT EXISTS (SELECT 1 FROM billing_account_plans a WHERE a.church_id = b.church_id AND a.starts_at <= NOW() AND a.ends_at > NOW() AND a.source = 'payment'))::int AS per_event`),
      pool.query(`SELECT m.plan, m.ends_at, c.church_name FROM (
                    SELECT church_id, plan, MAX(ends_at) AS ends_at, BOOL_OR(starts_at <= NOW()) AS started
                      FROM billing_account_plans WHERE ends_at > NOW() GROUP BY church_id, plan) m
                    JOIN churches c ON c.id = m.church_id WHERE m.started ORDER BY m.ends_at LIMIT 4`),
      pool.query(`SELECT c.church_name, b.created_at, COUNT(*) OVER()::int AS n FROM billing_payments b JOIN churches c ON c.id = b.church_id
                   WHERE ${WAITING_SQL} ORDER BY b.created_at DESC LIMIT 1`),
      ready ? pool.query(`SELECT COALESCE(SUM(i.organiser_share + i.fee), 0)::int AS guests_paid, COALESCE(SUM(i.fee), 0)::int AS fees,
                                 COUNT(i.id)::int AS tickets, COUNT(DISTINCT o.pre_event_id)::int AS events
                            FROM ticket_orders o JOIN ticket_items i ON i.order_id = o.id
                           WHERE o.status = 'paid' AND o.total > 0 AND ($1::timestamptz IS NULL OR o.paid_at >= $1::timestamptz)`, [from]) : { rows: [{}] },
      ready ? pool.query(`SELECT o.buyer_name, r.created_at, COUNT(*) OVER()::int AS n, SUM(r.amount) OVER()::int AS total
                            FROM ticket_refunds r JOIN ticket_orders o ON o.id = r.order_id WHERE r.status = 'to_send' ORDER BY r.created_at LIMIT 1`) : { rows: [] },
      ready ? pool.query("SELECT COUNT(*)::int AS n FROM ticket_bank_changes WHERE status = 'waiting'") : { rows: [{ n: 0 }] },
      ready ? organisersToPay() : []
    ]);
    const plansTotal = plans.rows.reduce((sum, row) => sum + row.total, 0);
    const sold = tickets.rows[0];
    const refund = refunds.rows[0];
    return res.json({
      range: rangeKey,
      earned: plansTotal + (sold.fees || 0),
      sources: [
        { key: 'tickets', label: 'Ticket fees', total: sold.fees || 0 },
        ...plans.rows.map((row) => ({ key: row.plan, label: PLAN_LABELS[row.plan] || row.plan, total: row.total }))
      ].filter((row) => row.total > 0).sort((a, b) => b.total - a.total),
      tickets: { guestsPaid: sold.guests_paid || 0, count: sold.tickets || 0, events: sold.events || 0 },
      onPlan: { monthly: onPlan.rows[0].monthly, perEvent: onPlan.rows[0].per_event },
      ending: ending.rows.map((row) => ({ organiser: row.church_name, planLabel: PLAN_LABELS[row.plan], endsAt: row.ends_at })),
      todo: {
        payouts: { count: due.length, total: due.reduce((sum, item) => sum + item, 0) },
        refunds: refund ? { count: refund.n, total: refund.total, buyer: refund.buyer_name, dueBy: refundDueBy(refund.created_at) } : { count: 0, total: 0 },
        bankChanges: changes.rows[0].n,
        payments: waiting.rows[0] ? { count: waiting.rows[0].n, organiser: waiting.rows[0].church_name, since: waiting.rows[0].created_at } : { count: 0 }
      }
    });
  } catch (error) {
    console.error('Admin money overview failed:', error.message);
    return res.status(500).json({ error: 'Could not load the money numbers. Please try again.' });
  }
};

// GET /api/admin/summary: small counts for the side menu badges.
let summaryCache = null;
// Organisers to pay for sales up to last Sunday night, plus refunds to send and bank changes to check (menu badge).
const countPayoutsWaiting = async () => {
  if (!(await ticketsReady())) return 0;
  const due = await organisersToPay();
  const refunds = await pool.query("SELECT COUNT(*)::int AS n FROM ticket_refunds WHERE status = 'to_send'");
  const changes = await pool.query("SELECT COUNT(*)::int AS n FROM ticket_bank_changes WHERE status = 'waiting'");
  return due.length + refunds.rows[0].n + changes.rows[0].n;
};

const getSummary = async (req, res) => {
  if (summaryCache && summaryCache.expires > Date.now()) return res.json(summaryCache.data);
  const [waitlist, help, payments] = await Promise.all([
    safe('summary.waitlist', `SELECT COUNT(*)::int AS n FROM waitlist_leads WHERE status = 'pending'`),
    safe('summary.help', `SELECT COUNT(*)::int AS n FROM help_tickets WHERE status = 'waiting'`),
    safe('summary.payments', `SELECT COUNT(*)::int AS n FROM billing_payments b WHERE ${WAITING_SQL}`)
  ]);
  let payoutsWaiting = 0;
  try {
    payoutsWaiting = await countPayoutsWaiting();
  } catch (error) {
    console.error('Admin payouts count failed:', error.message);
  }
  const data = { waitlistPending: n(waitlist), helpWaiting: n(help), payoutsWaiting, paymentsWaiting: n(payments), updatedAt: new Date().toISOString() };
  summaryCache = { data, expires: Date.now() + 60 * 1000 };
  return res.json(data);
};

const clearSummaryCache = () => { summaryCache = null; cache.clear(); };

// GET /api/admin/rsvp-alerts: events whose public RSVP page got unusually busy in the last 7 days.
// These alerts never pause QR emails; they are for the team to take a look.
const getRsvpAlerts = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT a.id, a.rsvp_count, a.window_minutes, a.created_at, pe.title, pe.slug, c.church_name
         FROM rsvp_volume_alerts a
         JOIN pre_events pe ON pe.id = a.pre_event_id
         LEFT JOIN churches c ON c.id = a.church_id
        WHERE a.created_at > NOW() - INTERVAL '7 days'
        ORDER BY a.created_at DESC
        LIMIT 10`
    );
    return res.json({
      alerts: result.rows.map((r) => ({
        id: r.id,
        count: r.rsvp_count,
        minutes: r.window_minutes,
        at: r.created_at,
        event: r.title,
        slug: r.slug,
        org: r.church_name || 'An organisation'
      }))
    });
  } catch (error) {
    // Before the Nov 2026 security SQL is run, the table does not exist yet: show no alerts.
    if (error.code === '42P01') return res.json({ alerts: [] });
    console.error('Admin RSVP alerts failed:', error.message);
    return res.status(500).json({ error: 'Could not load RSVP alerts.' });
  }
};

module.exports = { getOverview, getMoney, getSummary, getRsvpAlerts, clearSummaryCache, cityFromLocation, _cache: cache };
