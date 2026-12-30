// HQ export (Dec 2026): every city's RSVPs in one download (PDF or CSV, built in the browser).
// Read-only. Only the signed-in HQ's own cities are included; a city pass can't reach /api/cities.
const pool = require('../config/database');

const MAX_ROWS = 20000;
const RANGES = new Set(['upcoming', 'all']);

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// GET /api/cities/export?range=upcoming|all
exports.getExport = async (req, res) => {
  try {
    if (req.hqChurchId !== undefined) throw httpError(403, 'Open the Cities page from your HQ account to export.');
    const range = RANGES.has(req.query?.range) ? req.query.range : 'upcoming';

    const hqResult = await pool.query('SELECT id, church_name, parent_church_id FROM churches WHERE id = $1', [req.churchId]);
    const hq = hqResult.rows[0];
    if (!hq) throw httpError(404, 'Your account could not be found.');
    if (hq.parent_church_id) throw httpError(403, 'Only an HQ account can export its cities.');

    const cityResult = await pool.query(
      `SELECT id, COALESCE(NULLIF(TRIM(city_name), ''), church_name) AS city_name
         FROM churches WHERE parent_church_id = $1
        ORDER BY LOWER(COALESCE(NULLIF(TRIM(city_name), ''), church_name)), id`,
      [hq.id]
    );
    const cityIds = cityResult.rows.map((row) => row.id);

    // "Upcoming" matches the Cities page's open pages: anything that hasn't ended more than 12 hours ago.
    const pageResult = cityIds.length ? await pool.query(
      `SELECT id, church_id, title, event_date, venue_name, city
         FROM pre_events
        WHERE church_id = ANY($1::int[])${range === 'upcoming' ? " AND event_date >= NOW() - INTERVAL '12 hours'" : ''}
        ORDER BY event_date ASC, id ASC`,
      [cityIds]
    ) : { rows: [] };
    const pageIds = pageResult.rows.map((row) => row.id);

    const rsvpResult = pageIds.length ? await pool.query(
      `SELECT per.* FROM pre_event_rsvps per
        WHERE per.pre_event_id = ANY($1::int[])
        ORDER BY per.pre_event_id, per.created_at ASC, per.id ASC
        LIMIT $2`,
      [pageIds, MAX_ROWS + 1]
    ) : { rows: [] };
    const truncated = rsvpResult.rows.length > MAX_ROWS;
    const rsvpRows = truncated ? rsvpResult.rows.slice(0, MAX_ROWS) : rsvpResult.rows;

    const rsvpsByPage = new Map(pageIds.map((id) => [id, []]));
    rsvpRows.forEach((row) => {
      rsvpsByPage.get(row.pre_event_id).push({
        fullName: row.full_name || '',
        emailAddress: row.ticket_email || row.email_address || '',
        phoneNumber: row.phone_number || '',
        sex: row.sex || '',
        ticketTier: row.ticket_tier || '',
        ticketType: row.ticket_type || '',
        attendanceMode: row.attendance_mode || null,
        registrationSource: row.registration_source || 'legacy',
        status: row.status || 'pre_registered',
        qrSent: Boolean(row.checkin_qr_last_sent_at || row.checkin_qr_sent_at),
        checkedInAt: row.checked_in_at || null,
        createdAt: row.created_at
      });
    });

    const pagesByCity = new Map(cityIds.map((id) => [id, []]));
    pageResult.rows.forEach((row) => {
      pagesByCity.get(row.church_id).push({
        id: row.id,
        title: row.title,
        eventDate: row.event_date,
        venue: [row.venue_name, row.city].filter(Boolean).join(', '),
        rsvps: rsvpsByPage.get(row.id) || []
      });
    });

    return res.json({
      hqName: hq.church_name,
      range,
      truncated,
      maxRows: MAX_ROWS,
      cities: cityResult.rows.map((row) => ({ id: row.id, cityName: row.city_name, pages: pagesByCity.get(row.id) }))
    });
  } catch (error) {
    if (error && error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('City export error:', error);
    return res.status(500).json({ error: 'Could not prepare the export. Please try again.' });
  }
};
