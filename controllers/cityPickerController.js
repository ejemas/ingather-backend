// City picker (Dec 2026): HQ sets which RSVP page each of its cities sends guests to.
// See utils/cityPicker.js for how the public RSVP page uses it.
//
// Every request checks, on the server, that the HQ page belongs to the signed-in account, that each
// city belongs to that account, and that each chosen page belongs to that city.
const pool = require('../config/database');
const { MAX_ROUTES, isMissingSchema } = require('../utils/cityPicker');

const NOT_AVAILABLE = { available: false };

const parseId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
};

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// Everything the City picker card needs, or null when this page can't have a picker
// (not the signed-in account's page, or the account has no cities).
const loadSetup = async (db, churchId, preEventId) => {
  const page = await db.query('SELECT id FROM pre_events WHERE id = $1 AND church_id = $2', [preEventId, churchId]);
  if (page.rows.length === 0) throw httpError(404, 'Pre-event not found.');

  const cities = await db.query(
    `SELECT id, COALESCE(NULLIF(TRIM(city_name), ''), church_name) AS city_name
       FROM churches
      WHERE parent_church_id = $1
      ORDER BY LOWER(COALESCE(NULLIF(TRIM(city_name), ''), church_name)), id`,
    [churchId]
  );
  if (cities.rows.length === 0) return null;

  const cityIds = cities.rows.map((row) => row.id);
  const [pages, picker, routes] = await Promise.all([
    db.query(
      `SELECT id, church_id, title, event_date, slug, is_rsvp_active
         FROM pre_events
        WHERE church_id = ANY($1::int[])
        ORDER BY event_date DESC, id DESC`,
      [cityIds]
    ),
    db.query('SELECT enabled FROM pre_event_city_pickers WHERE pre_event_id = $1', [preEventId]),
    db.query('SELECT city_church_id, target_pre_event_id FROM pre_event_city_routes WHERE pre_event_id = $1', [preEventId])
  ]);

  const pagesByCity = new Map(cityIds.map((id) => [id, []]));
  pages.rows.forEach((row) => {
    pagesByCity.get(row.church_id).push({
      id: row.id,
      title: row.title,
      eventDate: row.event_date,
      slug: row.slug,
      isRsvpActive: row.is_rsvp_active !== false
    });
  });

  // A saved choice only counts while the city is still under this HQ and the page is still the city's.
  const validRoutes = routes.rows
    .filter((row) => (pagesByCity.get(row.city_church_id) || []).some((p) => p.id === row.target_pre_event_id))
    .map((row) => ({ cityId: row.city_church_id, preEventId: row.target_pre_event_id }));

  return {
    available: true,
    enabled: picker.rows[0]?.enabled === true,
    cities: cities.rows.map((row) => ({ id: row.id, cityName: row.city_name, preEvents: pagesByCity.get(row.id) })),
    routes: validRoutes
  };
};

const sendError = (res, error, fallback) => {
  if (isMissingSchema(error)) return res.json(NOT_AVAILABLE);
  if (error && error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  console.error(`${fallback}:`, error);
  return res.status(500).json({ error: `${fallback}. Please try again.` });
};

exports.getSetup = async (req, res) => {
  // A city pass (HQ managing a city) is refused before it gets here; this is a second guard.
  if (req.hqChurchId !== undefined) return res.json(NOT_AVAILABLE);
  const preEventId = parseId(req.params.preEventId);
  if (!preEventId) return res.status(400).json({ error: 'Invalid pre-event ID.' });
  try {
    const setup = await loadSetup(pool, req.churchId, preEventId);
    return res.json(setup || NOT_AVAILABLE);
  } catch (error) {
    return sendError(res, error, 'Could not load the city picker');
  }
};

exports.saveSetup = async (req, res) => {
  if (req.hqChurchId !== undefined) return res.status(403).json({ error: 'Open this page from your HQ account to change the city picker.' });
  const preEventId = parseId(req.params.preEventId);
  if (!preEventId) return res.status(400).json({ error: 'Invalid pre-event ID.' });

  const { enabled, routes } = req.body || {};
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether the city picker is on or off.' });
  if (!Array.isArray(routes) || routes.length > MAX_ROUTES) return res.status(400).json({ error: 'The city list is not valid.' });

  const cleanRoutes = [];
  const seenCities = new Set();
  for (const route of routes) {
    const cityId = parseId(route?.cityId);
    const targetId = parseId(route?.preEventId);
    if (!cityId || !targetId) return res.status(400).json({ error: 'The city list is not valid.' });
    if (seenCities.has(cityId)) return res.status(400).json({ error: 'Each city can only send guests to one page.' });
    seenCities.add(cityId);
    cleanRoutes.push({ cityId, targetId });
  }
  if (enabled && cleanRoutes.length === 0) {
    return res.status(400).json({ error: 'Choose an RSVP page for at least one city before switching the city picker on.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const page = await client.query('SELECT id FROM pre_events WHERE id = $1 AND church_id = $2 FOR UPDATE', [preEventId, req.churchId]);
    if (page.rows.length === 0) throw httpError(404, 'Pre-event not found.');

    if (cleanRoutes.length > 0) {
      const cityIds = cleanRoutes.map((route) => route.cityId);
      const targetIds = cleanRoutes.map((route) => route.targetId);
      const ownCities = await client.query(
        'SELECT id FROM churches WHERE id = ANY($1::int[]) AND parent_church_id = $2',
        [cityIds, req.churchId]
      );
      if (ownCities.rows.length !== cityIds.length) {
        throw httpError(400, 'One of these cities is no longer part of your HQ. Refresh the page and try again.');
      }
      const targets = await client.query('SELECT id, church_id FROM pre_events WHERE id = ANY($1::int[])', [targetIds]);
      const ownerOf = new Map(targets.rows.map((row) => [row.id, row.church_id]));
      if (cleanRoutes.some((route) => ownerOf.get(route.targetId) !== route.cityId)) {
        throw httpError(400, "One of the chosen pages doesn't belong to that city. Refresh the page and try again.");
      }
    }

    await client.query('DELETE FROM pre_event_city_routes WHERE pre_event_id = $1', [preEventId]);
    for (const route of cleanRoutes) {
      await client.query(
        'INSERT INTO pre_event_city_routes (pre_event_id, city_church_id, target_pre_event_id) VALUES ($1, $2, $3)',
        [preEventId, route.cityId, route.targetId]
      );
    }
    await client.query(
      `INSERT INTO pre_event_city_pickers (pre_event_id, enabled, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (pre_event_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`,
      [preEventId, enabled]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    if (isMissingSchema(error)) {
      return res.status(503).json({ error: 'The city picker is not switched on yet. Please try again later.' });
    }
    return sendError(res, error, 'Could not save the city picker');
  }
  client.release();

  try {
    const setup = await loadSetup(pool, req.churchId, preEventId);
    return res.json(setup || NOT_AVAILABLE);
  } catch (error) {
    return sendError(res, error, 'Could not load the city picker');
  }
};
