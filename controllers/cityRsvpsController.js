// HQ "All RSVPs" (Dec 2026): every city's RSVPs in one list on the Cities page, a page at a time.
// View-only. Only the signed-in HQ's own cities are included; a city pass can't reach /api/cities.
// Nothing is changed here: to act on a guest, HQ opens that city's dashboard as before.
const pool = require('../config/database');

const PAGE_SIZE = 25;
const RANGES = new Set(['upcoming', 'all']);
const STATUSES = new Set(['checked_in', 'qr_sent', 'not_sent']);

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// One word per guest: checked in, QR pass sent, or neither yet (as on the RSVP dashboard).
const STATUS_SQL = `CASE
    WHEN per.status = 'checked_in' THEN 'checked_in'
    WHEN per.checkin_qr_last_sent_at IS NOT NULL OR per.checkin_qr_sent_at IS NOT NULL THEN 'qr_sent'
    ELSE 'not_sent'
  END`;

// GET /api/cities/rsvps?range=upcoming|all&city=<id>&status=checked_in|qr_sent|not_sent&q=<text>&page=<n>
exports.listRsvps = async (req, res) => {
  try {
    if (req.hqChurchId !== undefined) throw httpError(403, 'Open the Cities page from your HQ account to see every city.');
    const range = RANGES.has(req.query?.range) ? req.query.range : 'upcoming';
    const status = STATUSES.has(req.query?.status) ? req.query.status : '';
    const cityFilter = /^\d{1,9}$/.test(String(req.query?.city || '')) ? Number(req.query.city) : null;
    const search = String(req.query?.q || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const page = Math.min(Math.max(parseInt(req.query?.page, 10) || 1, 1), 10000);

    const hqResult = await pool.query('SELECT id, church_name, parent_church_id FROM churches WHERE id = $1', [req.churchId]);
    const hq = hqResult.rows[0];
    if (!hq) throw httpError(404, 'Your account could not be found.');
    if (hq.parent_church_id) throw httpError(403, 'Only an HQ account can see all its cities.');

    const cityResult = await pool.query(
      `SELECT id, COALESCE(NULLIF(TRIM(city_name), ''), church_name) AS city_name
         FROM churches WHERE parent_church_id = $1
        ORDER BY LOWER(COALESCE(NULLIF(TRIM(city_name), ''), church_name)), id`,
      [hq.id]
    );
    const cities = cityResult.rows;
    const empty = { range, hqName: hq.church_name, pageSize: PAGE_SIZE, page: 1, total: 0, rsvps: [] };
    if (!cities.length) {
      return res.json({ ...empty, cities: [], totals: { rsvps: 0, checkedIn: 0, qrSent: 0, notSent: 0 } });
    }
    const cityIds = cities.map((row) => row.id);
    if (cityFilter !== null && !cityIds.includes(cityFilter)) throw httpError(404, 'That city is not part of your HQ.');

    // "Upcoming" matches the Cities page and the export: pages whose event hasn't ended more than 12 hours ago.
    const rangeSql = range === 'upcoming' ? " AND pe.event_date >= NOW() - INTERVAL '12 hours'" : '';

    // Counts per city for the whole range (the strip of city chips ignores the other filters).
    const countResult = await pool.query(
      `SELECT pe.church_id,
              COUNT(per.id)::int AS rsvps,
              COUNT(per.id) FILTER (WHERE ${STATUS_SQL} = 'checked_in')::int AS checked_in,
              COUNT(per.id) FILTER (WHERE ${STATUS_SQL} = 'qr_sent')::int AS qr_sent,
              COUNT(per.id) FILTER (WHERE ${STATUS_SQL} = 'not_sent')::int AS not_sent
         FROM pre_events pe
         JOIN pre_event_rsvps per ON per.pre_event_id = pe.id
        WHERE pe.church_id = ANY($1::int[])${rangeSql}
        GROUP BY pe.church_id`,
      [cityIds]
    );
    const countsByCity = new Map(countResult.rows.map((row) => [row.church_id, row]));
    const totals = { rsvps: 0, checkedIn: 0, qrSent: 0, notSent: 0 };
    countResult.rows.forEach((row) => {
      totals.rsvps += row.rsvps;
      totals.checkedIn += row.checked_in;
      totals.qrSent += row.qr_sent;
      totals.notSent += row.not_sent;
    });

    // The list itself, with the filters.
    const params = [cityFilter !== null ? [cityFilter] : cityIds];
    let where = `pe.church_id = ANY($1::int[])${rangeSql}`;
    if (status) {
      params.push(status);
      where += ` AND ${STATUS_SQL} = $${params.length}`;
    }
    if (search) {
      params.push(`%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
      const n = params.length;
      where += ` AND (per.full_name ILIKE $${n} OR COALESCE(to_jsonb(per)->>'ticket_email', per.email_address) ILIKE $${n} OR per.phone_number ILIKE $${n})`;
    }
    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total
         FROM pre_event_rsvps per JOIN pre_events pe ON pe.id = per.pre_event_id
        WHERE ${where}`,
      params
    );
    const total = totalResult.rows[0].total;
    const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const currentPage = Math.min(page, lastPage);

    const listResult = await pool.query(
      `SELECT per.id, per.full_name, COALESCE(to_jsonb(per)->>'ticket_email', per.email_address) AS email_address, per.phone_number, per.attendance_mode, per.created_at,
              to_jsonb(per)->>'ticket_tier' AS ticket_tier, ${STATUS_SQL} AS guest_status,
              pe.id AS pre_event_id, pe.church_id, pe.title, pe.event_date
         FROM pre_event_rsvps per JOIN pre_events pe ON pe.id = per.pre_event_id
        WHERE ${where}
        ORDER BY per.created_at DESC, per.id DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(currentPage - 1) * PAGE_SIZE}`,
      params
    );
    const cityNames = new Map(cities.map((row) => [row.id, row.city_name]));

    return res.json({
      ...empty,
      page: currentPage,
      total,
      totals,
      cities: cities.map((row) => {
        const counts = countsByCity.get(row.id);
        return { id: row.id, cityName: row.city_name, rsvps: counts?.rsvps || 0, checkedIn: counts?.checked_in || 0 };
      }),
      rsvps: listResult.rows.map((row) => ({
        id: row.id,
        cityId: row.church_id,
        cityName: cityNames.get(row.church_id) || '',
        preEventId: row.pre_event_id,
        pageTitle: row.title,
        eventDate: row.event_date,
        fullName: row.full_name || '',
        emailAddress: row.email_address || '',
        phoneNumber: row.phone_number || '',
        ticketTier: row.ticket_tier || '',
        attendanceMode: row.attendance_mode || null,
        status: row.guest_status,
        createdAt: row.created_at
      }))
    });
  } catch (error) {
    if (error && error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('City RSVP list error:', error);
    return res.status(500).json({ error: 'Could not load the RSVPs. Please try again.' });
  }
};
