// Personalized links (Jan 2027): choosing the name, and opening a page from it. See utils/eventLinks.js.
const pool = require('../config/database');
const { getGuestAllowance } = require('../utils/billingPlans');
const { getSettings } = require('../utils/ticketSales');
const { MAX_NAME, MAX_NAMES_PER_PAGE, cleanName, isMissingTable, isNameBlocked, linkUrl, nameProblem } = require('../utils/eventLinks');

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code, field: error.field });
  if (isMissingTable(error)) return res.status(503).json({ error: 'Personalized links are being set up. Please try again soon.', code: 'NOT_READY' });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

const getOwned = async (req) => {
  const result = await pool.query(
    'SELECT id, church_id, title, city, slug, event_date FROM pre_events WHERE id = $1 AND church_id = $2',
    [req.params.id, req.churchId]
  );
  if (!result.rows[0]) throw httpError(404, 'RSVP page not found.');
  return result.rows[0];
};

// Paid plans, and pages that sell tickets (the ticket fee covers them).
const getAccess = async (preEvent) => {
  const allowance = await getGuestAllowance(pool, preEvent);
  if (allowance.plan !== 'free') return { available: true, reason: null };
  if ((await getSettings(pool, preEvent.id)).selling) return { available: true, reason: null };
  return { available: false, reason: allowance.reason };
};

// Can this page use the name? Returns the words to show, or null when it can.
const takenProblem = async (queryable, preEvent, name) => {
  if (await isNameBlocked(name)) return 'Ingather does not allow this name. Try another one.';
  const row = (await queryable.query(
    `SELECT l.church_id, l.pre_event_id, pe.title
       FROM event_links l LEFT JOIN pre_events pe ON pe.id = l.pre_event_id
      WHERE l.name = $1`,
    [name]
  )).rows[0];
  if (!row || row.pre_event_id === preEvent.id) return null;
  if (row.church_id !== preEvent.church_id) return 'Another event has this name. Try adding your city or the year.';
  if (row.pre_event_id === null) return null; // the account's own deleted page
  return `Your event "${row.title}" uses this name. Choose a different one.`;
};

const suggestName = async (preEvent) => {
  const slugOf = (value, max) => String(value || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').slice(0, max).replace(/^-+|-+$/g, '');
  const base = slugOf(preEvent.title, MAX_NAME);
  const short = slugOf(preEvent.title, MAX_NAME - 12);
  const year = new Date(preEvent.event_date).getFullYear();
  const options = [base, `${short}-${slugOf(preEvent.city, 11)}`, `${short}-${year}`];
  for (const name of options) {
    // eslint-disable-next-line no-await-in-loop
    if (!nameProblem(name) && !(await takenProblem(pool, preEvent, name))) return name;
  }
  return '';
};

// GET /api/pre-events/:id/link
exports.getLink = async (req, res) => {
  try {
    const preEvent = await getOwned(req);
    const current = (await pool.query('SELECT name FROM event_links WHERE pre_event_id = $1 AND is_current', [preEvent.id])).rows[0];
    const access = await getAccess(preEvent);
    return res.json({
      ready: true,
      available: access.available,
      reason: access.reason,
      canUpgrade: !access.available && access.reason !== 'hq_billed' && req.hqChurchId === undefined,
      name: current?.name || '',
      suggestion: current ? '' : await suggestName(preEvent)
    });
  } catch (error) {
    // Before the SQL has run, the button simply stays hidden.
    if (isMissingTable(error)) return res.json({ ready: false });
    return sendError(res, error, 'Could not load your link. Please try again.');
  }
};

// GET /api/pre-events/:id/link/check?name=
exports.checkLink = async (req, res) => {
  try {
    const preEvent = await getOwned(req);
    const name = cleanName(req.query.name);
    const problem = nameProblem(name) || await takenProblem(pool, preEvent, name);
    return res.json({ name, ok: !problem, problem });
  } catch (error) {
    return sendError(res, error, 'Could not check this name. Please try again.');
  }
};

// PUT /api/pre-events/:id/link  { name }
exports.saveLink = async (req, res) => {
  let client;
  try {
    const preEvent = await getOwned(req);
    const name = cleanName(req.body?.name);
    const problem = nameProblem(name);
    if (problem) throw httpError(400, problem, { field: 'name' });
    if (!(await getAccess(preEvent)).available) {
      throw httpError(403, 'Personalized links come with every paid plan. Upgrade this event to use one.', { code: 'PLAN_REQUIRED' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    // One save at a time for each page.
    await client.query('SELECT id FROM pre_events WHERE id = $1 FOR UPDATE', [preEvent.id]);
    const taken = await takenProblem(client, preEvent, name);
    if (taken) throw httpError(409, taken, { field: 'name', code: 'NAME_TAKEN' });
    const names = (await client.query('SELECT name FROM event_links WHERE pre_event_id = $1', [preEvent.id])).rows.map((row) => row.name);
    if (!names.includes(name) && names.length >= MAX_NAMES_PER_PAGE) {
      throw httpError(400, `An event can have up to ${MAX_NAMES_PER_PAGE} names. Use one of its earlier names: ${names.join(', ')}.`, { field: 'name' });
    }
    await client.query('UPDATE event_links SET is_current = FALSE WHERE pre_event_id = $1 AND is_current', [preEvent.id]);
    const saved = await client.query(
      `INSERT INTO event_links (name, church_id, pre_event_id) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET pre_event_id = EXCLUDED.pre_event_id, is_current = TRUE
         WHERE event_links.church_id = EXCLUDED.church_id
           AND (event_links.pre_event_id IS NULL OR event_links.pre_event_id = EXCLUDED.pre_event_id)
       RETURNING name`,
      [name, preEvent.church_id, preEvent.id]
    );
    // Someone else saved the same name a moment earlier.
    if (saved.rowCount === 0) throw httpError(409, 'Another event has this name. Try adding your city or the year.', { field: 'name', code: 'NAME_TAKEN' });
    await client.query('COMMIT');
    return res.json({ name, publicUrl: linkUrl(name) });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return sendError(res, error, 'Could not save your link. Please try again.');
  } finally {
    if (client) client.release();
  }
};

// GET /api/pre-events/link/:name  (public) -> { slug } of the page this name opens
exports.openLink = async (req, res) => {
  try {
    const name = cleanName(req.params.name);
    const row = nameProblem(name) ? null : (await pool.query(
      'SELECT pe.slug FROM event_links l JOIN pre_events pe ON pe.id = l.pre_event_id WHERE l.name = $1',
      [name]
    )).rows[0];
    if (!row) return res.status(404).json({ error: 'Page not found.' });
    return res.json({ slug: row.slug });
  } catch (error) {
    if (isMissingTable(error)) return res.status(404).json({ error: 'Page not found.' });
    return sendError(res, error, 'Could not open this page. Please try again.');
  }
};
