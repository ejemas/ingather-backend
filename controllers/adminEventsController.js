// Admin Events: every event across Ingather, live, upcoming and past. Totals only.
// Times are Nigeria time, the same clock organisers set their events in.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { PLAN_LABELS, FREE_GUEST_LIMIT, MONTHLY_GUEST_LIMIT } = require('../utils/billingPlans');
const { ticketsReady } = require('../utils/ticketSales');
const { sanitizeTiers, hasPrice } = require('../utils/ticketTiers');

const PAGE_SIZE = 25;
const EXPORT_LIMIT = 10000;
const TABS = ['live', 'upcoming', 'past'];

// Ingather has two kinds of event:
//  - a check-in event (programs table), with its own date, start and end time, and
//  - an RSVP page (pre_events table), which organisers often open weeks before they
//    create the check-in event. Until a check-in event is linked, the RSVP page is the event.
// Both are listed here. A check-in event linked to an RSVP page appears once, as the check-in event.
//
// Check-in event times are Nigeria wall-clock times. RSVP page dates are saved in UTC,
// so they are moved to Nigeria time here. An end time before the start time means past midnight.
// An RSVP page with no check-in event counts as live for 6 hours from its start time.
const RSVP_LIVE_HOURS = 6;
// RSVP pages stop taking RSVPs 12 hours after the event starts, or earlier if the organiser chose.
const RSVP_GRACE_HOURS = 12;

// RSVP page dates are saved by this server through node-postgres, which writes them in the
// server's own time zone (UTC on Render, Nigeria time on a laptop). Read them back the same way,
// exactly as the organiser app does, so the admin shows the same times.
const SERVER_TZ = (() => {
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return /^[A-Za-z0-9_+\-/]{1,64}$/.test(tz) ? tz : 'UTC';
})();

const BASE = `
  WITH now_local AS (SELECT (NOW() AT TIME ZONE 'Africa/Lagos') AS t, (NOW() AT TIME ZONE '${SERVER_TZ}') AS server_now),
  pe_open AS (
    SELECT pe.*,
      (pe.is_rsvp_active IS NOT FALSE
        AND now_local.server_now < LEAST(COALESCE(pe.rsvp_closes_at, 'infinity'::timestamp), pe.event_date + INTERVAL '${RSVP_GRACE_HOURS} hours')
      ) AS rsvp_open
      FROM pre_events pe, now_local
  ),
  ev AS (
    SELECT 'program'::text AS kind, p.id, p.title, p.is_active, p.church_id,
           c.church_name, c.branch_name, c.email AS org_email,
           (p.date + p.start_time) AS starts_local,
           (p.date + p.end_time + CASE WHEN p.end_time < p.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END) AS ends_local,
           link.id AS pre_event_id, link.rsvp_open
      FROM programs p JOIN churches c ON c.id = p.church_id
      LEFT JOIN LATERAL (SELECT po.id, po.rsvp_open FROM pe_open po WHERE po.program_id = p.id ORDER BY po.id LIMIT 1) link ON TRUE
    UNION ALL
    SELECT 'rsvp'::text, pe.id, pe.title, TRUE, pe.church_id,
           c.church_name, c.branch_name, c.email,
           ((pe.event_date AT TIME ZONE '${SERVER_TZ}') AT TIME ZONE 'Africa/Lagos'),
           ((pe.event_date AT TIME ZONE '${SERVER_TZ}') AT TIME ZONE 'Africa/Lagos') + INTERVAL '${RSVP_LIVE_HOURS} hours',
           pe.id, pe.rsvp_open
      FROM pe_open pe JOIN churches c ON c.id = pe.church_id
     WHERE pe.event_date IS NOT NULL
       AND (pe.program_id IS NULL OR NOT EXISTS (SELECT 1 FROM programs p2 WHERE p2.id = pe.program_id))
  ),
  ev2 AS (
    SELECT ev.*,
      CASE WHEN ev.starts_local > now_local.t THEN 'upcoming'
           WHEN ev.ends_local < now_local.t OR NOT ev.is_active THEN 'past'
           ELSE 'live' END AS state
      FROM ev, now_local
  )`;

const ORDER = {
  live: 'ORDER BY starts_local ASC',
  upcoming: 'ORDER BY starts_local ASC',
  past: 'ORDER BY starts_local DESC'
};

const orgName = (row) => {
  const branch = String(row.branch_name || '').trim();
  return branch && branch.toLowerCase() !== 'main' && !row.church_name.toLowerCase().includes(branch.toLowerCase())
    ? `${row.church_name}, ${branch}`
    : row.church_name;
};

const filters = (query) => {
  const params = [];
  const where = [];
  const search = String(query.q || '').trim().slice(0, 120);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(title ILIKE $${params.length} OR church_name ILIKE $${params.length} OR branch_name ILIKE $${params.length})`);
  }
  return { params, where };
};

const iso = (v) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}T${String(v.getHours()).padStart(2, '0')}:${String(v.getMinutes()).padStart(2, '0')}` : v ? String(v).replace(' ', 'T').slice(0, 16) : null);

// Public id: check-in events are plain numbers ("42"); RSVP pages without one start with "r" ("r17").
const publicId = (row) => (row.kind === 'rsvp' ? `r${row.id}` : String(row.id));

const mapEvent = (row) => {
  const registered = row.pre_event_id ? row.registered : null;
  return {
    id: publicId(row),
    kind: row.kind,
    title: row.title,
    org: orgName(row),
    orgId: row.church_id,
    orgEmail: row.org_email,
    // Nigeria-local wall-clock times, e.g. "2026-11-13T17:00"
    startsAt: iso(row.starts_local),
    endsAt: row.kind === 'rsvp' ? null : iso(row.ends_local),
    state: row.state,
    hasRsvp: Boolean(row.pre_event_id),
    rsvpOpen: Boolean(row.pre_event_id && row.rsvp_open),
    hasCheckIn: row.kind === 'program',
    registered,
    checkedIn: row.checked_in,
    showedUp: registered ? Math.round((row.rsvp_came / registered) * 100) : null
  };
};

// For an RSVP page with no check-in event, "checked in" means guests scanned with the RSVP scanner.
const STATS = `
  COALESCE((SELECT COUNT(*) FROM pre_event_rsvps r WHERE r.pre_event_id = ev2.pre_event_id), 0)::int AS registered,
  CASE WHEN ev2.kind = 'program'
    THEN (SELECT COUNT(*) FROM attendees a WHERE a.program_id = ev2.id AND a.status = 'checked_in')
    ELSE (SELECT COUNT(*) FROM pre_event_rsvps r WHERE r.pre_event_id = ev2.id AND r.checked_in_at IS NOT NULL)
  END::int AS checked_in,
  CASE WHEN ev2.kind = 'program'
    THEN (SELECT COUNT(*) FROM attendees a WHERE a.program_id = ev2.id AND a.status = 'checked_in' AND a.pre_event_rsvp_id IS NOT NULL)
    ELSE (SELECT COUNT(*) FROM pre_event_rsvps r WHERE r.pre_event_id = ev2.id AND r.checked_in_at IS NOT NULL)
  END::int AS rsvp_came`;

// Plan, free guests used, tickets sold and personalized link for a page of events, in a few queries.
// Never fails the list: if one of these can't be read, the events still show without it.
const addPlans = async (events, rows) => {
  const ids = rows.map((row) => row.pre_event_id).filter(Boolean);
  if (!ids.length) return events;
  try {
    const selling = await ticketsReady();
    const free = selling ? 'AND COALESCE(ticket_price, 0) = 0' : '';
    const [pages, links] = await Promise.all([
      pool.query(
        `SELECT pe.id, pe.ticket_tiers, c.parent_church_id, b.plan, b.guest_limit, b.source, m.plan AS month_plan, m.source AS month_source,
                (SELECT COUNT(*) FROM pre_event_rsvps r WHERE r.pre_event_id = pe.id ${free})::int AS used
                ${selling ? `, COALESCE((SELECT ts.selling FROM ticket_settings ts WHERE ts.pre_event_id = pe.id), FALSE) AS selling,
                (SELECT COUNT(*) FROM ticket_items i JOIN ticket_orders o ON o.id = i.order_id
                  WHERE o.pre_event_id = pe.id AND o.status = 'paid' AND i.refunded_at IS NULL)::int AS sold` : ', FALSE AS selling, 0 AS sold'}
           FROM pre_events pe JOIN churches c ON c.id = pe.church_id
           LEFT JOIN billing_event_plans b ON b.pre_event_id = pe.id
           LEFT JOIN LATERAL (
             SELECT a.plan, a.source FROM billing_account_plans a
              WHERE a.starts_at <= NOW() AND a.ends_at > NOW()
                AND ((a.church_id = c.id AND a.plan IN ('recurring', 'hq_monthly')) OR (a.church_id = c.parent_church_id AND a.plan = 'hq_monthly'))
              ORDER BY a.ends_at DESC LIMIT 1) m ON TRUE
          WHERE pe.id = ANY($1::int[])`, [ids]
      ),
      pool.query('SELECT pre_event_id, name FROM event_links WHERE is_current AND pre_event_id = ANY($1::int[])', [ids]).catch(() => ({ rows: [] }))
    ]);
    const byPage = new Map(pages.rows.map((row) => [row.id, row]));
    const names = new Map(links.rows.map((row) => [row.pre_event_id, row.name]));
    return events.map((event, index) => {
      const page = byPage.get(rows[index].pre_event_id);
      if (!page) return event;
      const monthly = page.month_plan && (!page.guest_limit || page.guest_limit < MONTHLY_GUEST_LIMIT);
      const plan = monthly ? page.month_plan : page.plan;
      const tiers = sanitizeTiers(page.ticket_tiers).filter(hasPrice);
      return {
        ...event,
        plan: {
          label: plan ? PLAN_LABELS[plan] : page.parent_church_id ? 'Not covered by HQ' : PLAN_LABELS.free,
          gift: (monthly ? page.month_source : page.source) === 'admin',
          used: page.used,
          limit: plan ? (monthly ? MONTHLY_GUEST_LIMIT : page.guest_limit) : page.parent_church_id ? 0 : FREE_GUEST_LIMIT
        },
        tickets: page.selling || page.sold ? { sold: page.sold, total: tiers.reduce((sum, tier) => sum + Number(tier.quantity || 0), 0) } : null,
        link: names.get(page.id) || null
      };
    });
  } catch (error) {
    console.warn('Admin event plans:', error.message);
    return events;
  }
};

// GET /api/admin/events?tab=live|upcoming|past&q=&page=1
const listEvents = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { params, where } = filters(req.query);
  try {
    const counts = await pool.query(
      `${BASE} SELECT state, COUNT(*)::int AS n FROM ev2 ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY state`,
      params
    );
    const byState = Object.fromEntries(counts.rows.map((r) => [r.state, r.n]));
    // With no tab chosen, open on Live when something is live, otherwise Past.
    const tab = TABS.includes(req.query.tab) ? req.query.tab : (byState.live ? 'live' : 'past');
    const tabParams = [...params, tab];
    const rows = await pool.query(
      `${BASE} SELECT ev2.*, ${STATS} FROM ev2
        WHERE ${[...where, `state = $${tabParams.length}`].join(' AND ')}
        ${ORDER[tab]} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      tabParams
    );
    return res.json({
      tab,
      page,
      pageSize: PAGE_SIZE,
      total: byState[tab] || 0,
      counts: { live: byState.live || 0, upcoming: byState.upcoming || 0, past: byState.past || 0 },
      events: await addPlans(rows.rows.map(mapEvent), rows.rows)
    });
  } catch (error) {
    console.error('Admin events list failed:', error.message);
    return res.status(500).json({ error: 'Could not load events. Please try again.' });
  }
};

const safeRows = async (sql, params) => {
  try {
    return (await pool.query(sql, params)).rows;
  } catch (error) {
    console.warn('Admin event detail:', error.message);
    return null;
  }
};

const rsvpWordsFor = (page, open) => {
  if (!page) return 'No RSVP page';
  return `${open ? 'Open, taking RSVPs' : 'Closed'}${page.discover_enabled ? ', on Discover' : ''}`;
};

// GET /api/admin/events/:id   (a number for a check-in event, "r" + number for an RSVP page)
const getEvent = async (req, res) => {
  const raw = String(req.params.id || '');
  const isRsvp = /^r\d+$/.test(raw);
  const id = parseInt(isRsvp ? raw.slice(1) : raw, 10);
  if (!Number.isInteger(id) || id < 1 || !/^r?\d+$/.test(raw)) return res.status(404).json({ error: 'Event not found.' });
  try {
    const base = await pool.query(
      `${BASE} SELECT ev2.*, ${STATS} FROM ev2 WHERE ev2.kind = $1 AND ev2.id = $2`,
      [isRsvp ? 'rsvp' : 'program', id]
    );
    if (!base.rows.length) return res.status(404).json({ error: 'Event not found.' });
    const row = base.rows[0];
    const [event] = await addPlans([mapEvent(row)], [row]);

    const [page, qr] = await Promise.all([
      row.pre_event_id
        ? safeRows('SELECT is_rsvp_active, rsvp_closes_at, discover_enabled, virtual_attendance_enabled FROM pre_events WHERE id = $1', [row.pre_event_id])
        : Promise.resolve([]),
      row.pre_event_id
        ? safeRows('SELECT COUNT(*)::int AS n FROM pre_event_rsvps WHERE pre_event_id = $1 AND checkin_qr_sent_at IS NOT NULL', [row.pre_event_id])
        : Promise.resolve([])
    ]);
    const pageRow = page && page[0];
    const common = {
      rsvpPage: rsvpWordsFor(pageRow, row.rsvp_open),
      qrEmailed: row.pre_event_id ? (qr && qr[0] ? qr[0].n : null) : null
    };

    // RSVP page with no check-in event yet: numbers come from the RSVP list itself.
    if (isRsvp) {
      const [regs, busiest] = await Promise.all([
        safeRows(`SELECT COUNT(*) FILTER (WHERE first_timer = TRUE)::int AS first_timers,
                         COUNT(*) FILTER (WHERE checked_in_at IS NOT NULL AND first_timer = TRUE)::int AS first_timers_came
                    FROM pre_event_rsvps WHERE pre_event_id = $1`, [id]),
        safeRows(`SELECT date_bin('30 minutes', (checked_in_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos', TIMESTAMP '2000-01-01') AS slot, COUNT(*)::int AS n
                    FROM pre_event_rsvps WHERE pre_event_id = $1 AND checked_in_at IS NOT NULL
                   GROUP BY 1 ORDER BY n DESC, slot ASC LIMIT 1`, [id])
      ]);
      const r = regs && regs[0];
      return res.json({
        event: {
          ...event,
          ...common,
          walkIns: null,
          checkInType: 'No check-in event yet',
          busiestSlot: busiest && busiest[0] ? iso(busiest[0].slot) : null,
          extras: pageRow?.virtual_attendance_enabled ? 'Virtual attendance' : 'None',
          firstTimersRegistered: r ? r.first_timers : null,
          how: {
            preRegistered: event.checkedIn,
            walkIns: null,
            proxy: 0,
            manual: 0,
            firstTimers: r ? r.first_timers_came : null
          }
        }
      });
    }

    const [program, how, busiest, extras] = await Promise.all([
      safeRows('SELECT tracking_mode, flyer_type, gifting_enabled, winners_selected FROM programs WHERE id = $1', [id]),
      // Same rules the organiser's guest list uses to label how each person came in.
      safeRows(`SELECT
          COUNT(*) FILTER (WHERE pre_event_rsvp_id IS NOT NULL)::int AS pre_registered,
          COUNT(*) FILTER (WHERE pre_event_rsvp_id IS NULL AND proxy_host_fingerprint IS NOT NULL)::int AS proxy,
          COUNT(*) FILTER (WHERE pre_event_rsvp_id IS NULL AND proxy_host_fingerprint IS NULL AND device_fingerprint LIKE 'manual-%')::int AS manual,
          COUNT(*) FILTER (WHERE pre_event_rsvp_id IS NULL AND proxy_host_fingerprint IS NULL AND device_fingerprint NOT LIKE 'manual-%')::int AS walk_in,
          COUNT(*) FILTER (WHERE first_timer = TRUE)::int AS first_timers,
          COUNT(*) FILTER (WHERE attendance_mode = 'virtual')::int AS virtual
        FROM attendees WHERE program_id = $1 AND status = 'checked_in'`, [id]),
      // Check-in times are stored in UTC; the busiest half hour is shown in Nigeria time.
      safeRows(`SELECT date_bin('30 minutes', (checked_in_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos', TIMESTAMP '2000-01-01') AS slot,
                       COUNT(*)::int AS n
                  FROM attendees WHERE program_id = $1 AND status = 'checked_in' AND checked_in_at IS NOT NULL
                 GROUP BY 1 ORDER BY n DESC, slot ASC LIMIT 1`, [id]),
      safeRows('SELECT EXISTS (SELECT 1 FROM event_sponsors WHERE program_id = $1) AS sponsors', [id])
    ]);

    const p = program && program[0];
    const h = how && how[0];
    const extraWords = [
      p?.flyer_type === 'personalized' && 'Personalised flyer',
      p?.gifting_enabled && `gifting${p.winners_selected ? ` (${p.winners_selected} winners)` : ''}`,
      extras && extras[0]?.sponsors && 'sponsors',
      h && h.virtual > 0 && 'virtual check-in'
    ].filter(Boolean);

    return res.json({
      event: {
        ...event,
        ...common,
        walkIns: h ? h.walk_in : null,
        checkInType: p?.tracking_mode === 'collect-data' ? 'Guest details' : 'Head count only',
        busiestSlot: busiest && busiest[0] ? iso(busiest[0].slot) : null,
        extras: extraWords.length ? extraWords.join(', ').replace(/^./, (c) => c.toUpperCase()) : 'None',
        how: h ? {
          preRegistered: h.pre_registered,
          walkIns: h.walk_in,
          proxy: h.proxy,
          manual: h.manual,
          firstTimers: h.first_timers
        } : null
      }
    });
  } catch (error) {
    console.error('Admin event detail failed:', error.message);
    return res.status(500).json({ error: 'Could not load this event. Please try again.' });
  }
};

const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// GET /api/admin/events/export?tab=&q=
const exportEvents = async (req, res) => {
  const tab = TABS.includes(req.query.tab) ? req.query.tab : 'past';
  const { params, where } = filters(req.query);
  const tabParams = [...params, tab];
  try {
    const result = await pool.query(
      `${BASE} SELECT ev2.*, ${STATS} FROM ev2 WHERE ${[...where, `state = $${tabParams.length}`].join(' AND ')} ${ORDER[tab]} LIMIT ${EXPORT_LIMIT}`,
      tabParams
    );
    const lines = [
      ['Event', 'Organisation', 'Starts (Nigeria time)', 'Ends (Nigeria time)', 'Check-in event', 'RSVP page', 'Registered', 'Checked in', 'Showed up %', 'Status'].join(','),
      ...result.rows.map((r) => {
        const e = mapEvent(r);
        return [e.title, e.org, e.startsAt?.replace('T', ' '), e.endsAt?.replace('T', ' '), e.hasCheckIn ? 'Yes' : 'Not yet', e.hasRsvp ? (e.rsvpOpen ? 'Open' : 'Closed') : 'None',
          e.registered, e.checkedIn, e.showedUp, { live: 'Live', upcoming: 'Upcoming', past: 'Ended' }[e.state]].map(csvCell).join(',');
      })
    ];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported events', detail: `${result.rows.length} rows (${tab})` });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ingather-events-${tab}-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(`﻿${lines.join('\r\n')}`);
  } catch (error) {
    console.error('Admin events export failed:', error.message);
    return res.status(500).json({ error: 'Could not export. Please try again.' });
  }
};

module.exports = { listEvents, getEvent, exportEvents };
