// City picker (Dec 2026): one HQ RSVP link where each guest chooses their city and is sent to
// that city's own RSVP page. The guest then registers on the city's page as normal, so they get
// the city's QR pass, the city's success page and community links, and land in the city's guest list.
//
// Tables (sql/2026-12-03-city-picker.sql):
//   pre_event_city_pickers  one row per HQ page: is the picker switched on
//   pre_event_city_routes   one row per city: which of the city's RSVP pages it sends guests to
const pool = require('../config/database');

const MAX_ROUTES = 100;

const isMissingSchema = (error) => Boolean(error) && (error.code === '42703' || error.code === '42P01');

// The cities a guest can choose on a public HQ RSVP page, or null when the page has no picker.
// Only cities that still belong to the page's HQ, pointing at a page that still belongs to that
// city, are listed. This never throws: any problem means the page simply shows its normal form.
const getPublicCityPicker = async (preEventId) => {
  const id = Number(preEventId);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const result = await pool.query(
      `SELECT COALESCE(NULLIF(TRIM(city.city_name), ''), city.church_name) AS city_name, target.slug
         FROM pre_event_city_pickers picker
         JOIN pre_events hq_page ON hq_page.id = picker.pre_event_id
         JOIN pre_event_city_routes route ON route.pre_event_id = picker.pre_event_id
         JOIN churches city ON city.id = route.city_church_id AND city.parent_church_id = hq_page.church_id
         JOIN pre_events target ON target.id = route.target_pre_event_id AND target.church_id = city.id
        WHERE picker.pre_event_id = $1 AND picker.enabled = TRUE
        ORDER BY LOWER(COALESCE(NULLIF(TRIM(city.city_name), ''), city.church_name)), city.id`,
      [id]
    );
    if (result.rows.length === 0) return null;
    return {
      options: result.rows.map((row) => ({ cityName: row.city_name, slug: row.slug }))
    };
  } catch (error) {
    if (!isMissingSchema(error)) console.error('City picker lookup error:', error.message);
    return null;
  }
};

module.exports = {
  MAX_ROUTES,
  isMissingSchema,
  getPublicCityPicker
};
