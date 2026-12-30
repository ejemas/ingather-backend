// "I'll be attending" flyers (Dec 2026, paid plans). The organiser uploads a design and marks where
// the guest's photo and name go. Each guest's flyer is drawn on their own phone: photos never reach
// Ingather. The server checks the plan on every read and save, so the page can't be tricked into it.
const pool = require('../config/database');
const { uploadEventFlyer, deleteEventFlyer } = require('../utils/supabaseStorage');
const { getGuestAllowance, countGuests } = require('../utils/billingPlans');

// Transparent designs saved from Safari arrive as PNG, which is bigger. The API accepts 5 MB in all.
const MAX_DESIGN_BYTES = 3 * 1024 * 1024;
const SHAPES = new Set(['square', 'rounded', 'circle']);
const HEX = /^#[0-9a-f]{6}$/i;
const isMissingTable = (error) => error?.code === '42P01';
const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// Positions are fractions of the design (0 to 1), so they fit any image size.
const cleanBox = (box, fallback, minW, minH) => {
  const num = (value, alt) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : alt);
  const w = Math.min(1, Math.max(minW, num(box?.w, fallback.w)));
  const h = Math.min(1, Math.max(minH, num(box?.h, fallback.h)));
  const round = (value) => Math.round(value * 100000) / 100000;
  return {
    x: round(Math.min(1 - w, Math.max(0, num(box?.x, fallback.x)))),
    y: round(Math.min(1 - h, Math.max(0, num(box?.y, fallback.y)))),
    w: round(w),
    h: round(h)
  };
};

// The designer's own pixel size, kept only to show measurements (the stored image may be smaller).
const cleanSize = (size) => {
  const w = Math.round(Number(size?.w));
  const h = Math.round(Number(size?.h));
  return [w, h].every((side) => side >= 200 && side <= 20000) ? { w, h } : null;
};

const cleanConfig = (config = {}) => ({
  size: cleanSize(config.size),
  photo: {
    ...cleanBox(config.photo, { x: 0.2685, y: 0.436, w: 0.46296, h: 0.37037 }, 0.08, 0.06),
    shape: SHAPES.has(config.photo?.shape) ? config.photo.shape : 'rounded',
    behind: config.photo?.behind === true
  },
  name: {
    ...cleanBox(config.name, { x: 0.2315, y: 0.78, w: 0.53704, h: 0.07704 }, 0.12, 0.025),
    textColor: HEX.test(config.name?.textColor || '') ? config.name.textColor.toUpperCase() : '#111111',
    // null means no bar behind the name.
    barColor: HEX.test(config.name?.barColor || '') ? config.name.barColor.toUpperCase() : null
  }
});

const mapFlyer = (row) => ({
  enabled: row.enabled,
  publicLink: row.public_link,
  designUrl: row.design_url,
  designName: row.design_name,
  width: row.design_width,
  height: row.design_height,
  config: cleanConfig(row.config || {}),
  madeCount: row.made_count
});

const getFlyerRow = async (preEventId) => (
  (await pool.query('SELECT * FROM pre_event_flyers WHERE pre_event_id = $1', [preEventId])).rows[0] || null
);

const getOwned = async (req) => {
  const result = await pool.query('SELECT id, church_id, slug FROM pre_events WHERE id = $1 AND church_id = $2', [req.params.id, req.churchId]);
  if (!result.rows[0]) throw httpError(404, 'RSVP page not found.');
  return result.rows[0];
};

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code, field: error.field });
  if (isMissingTable(error)) return res.status(503).json({ error: 'Flyers are being set up. Please try again soon.', code: 'NOT_READY' });
  if (/still too large|exceeded the maximum/i.test(error?.message || '')) {
    return res.status(400).json({ error: 'That design is too large even after compressing. Export a smaller image and try again.', field: 'design' });
  }
  if (/valid JPEG|payload is invalid|not supported/i.test(error?.message || '')) {
    return res.status(400).json({ error: 'That design could not be read. Use a JPEG, PNG or WebP image.', field: 'design' });
  }
  if (/Supabase/i.test(error?.message || '')) {
    console.error('Flyer design upload error:', error.message);
    return res.status(502).json({ error: 'We could not upload your design right now. Please try again in a moment.', field: 'design' });
  }
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

// GET /api/pre-events/:id/flyer
exports.getFlyer = async (req, res) => {
  try {
    const preEvent = await getOwned(req);
    const [row, allowance, rsvps] = await Promise.all([
      getFlyerRow(preEvent.id), getGuestAllowance(pool, preEvent), countGuests(pool, preEvent.id)
    ]);
    const paid = allowance.plan !== 'free';
    return res.json({
      ready: true,
      available: paid,
      reason: paid ? null : allowance.reason,
      canUpgrade: !paid && allowance.reason !== 'hq_billed' && req.hqChurchId === undefined,
      slug: preEvent.slug,
      rsvps,
      flyer: row ? mapFlyer(row) : null
    });
  } catch (error) {
    // Before the SQL has run, the section simply stays hidden.
    if (isMissingTable(error)) return res.json({ ready: false, available: false, flyer: null });
    return sendError(res, error, 'Could not load the flyer. Please try again.');
  }
};

// PUT /api/pre-events/:id/flyer  { enabled, publicLink, config, design?: { dataUrl, originalName, width, height } }
exports.saveFlyer = async (req, res) => {
  let uploaded = null;
  try {
    const preEvent = await getOwned(req);
    const allowance = await getGuestAllowance(pool, preEvent);
    if (allowance.plan === 'free') {
      throw httpError(403, 'The "I\'ll be attending" flyer comes with paid plans. Upgrade this event to use it.', { code: 'PLAN_REQUIRED' });
    }
    const existing = await getFlyerRow(preEvent.id);
    const design = req.body.design?.dataUrl ? req.body.design : null;
    if (!existing && !design) throw httpError(400, 'Add your flyer design first.', { field: 'design' });

    let width = existing?.design_width;
    let height = existing?.design_height;
    if (design) {
      width = Math.round(Number(design.width));
      height = Math.round(Number(design.height));
      if (![width, height].every((side) => side >= 200 && side <= 4000)) {
        throw httpError(400, 'That design is too small. Use an image at least 200 pixels wide.', { field: 'design' });
      }
      uploaded = await uploadEventFlyer({ churchId: preEvent.church_id, folder: 'attending', dataUrl: design.dataUrl, maxBytes: MAX_DESIGN_BYTES });
    }

    const result = await pool.query(
      `INSERT INTO pre_event_flyers
         (pre_event_id, enabled, public_link, design_url, design_storage_path, design_name, design_width, design_height, config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (pre_event_id) DO UPDATE
         SET enabled = EXCLUDED.enabled, public_link = EXCLUDED.public_link, design_url = EXCLUDED.design_url,
             design_storage_path = EXCLUDED.design_storage_path, design_name = EXCLUDED.design_name,
             design_width = EXCLUDED.design_width, design_height = EXCLUDED.design_height,
             config = EXCLUDED.config, updated_at = NOW()
       RETURNING *`,
      [
        preEvent.id,
        req.body.enabled !== false,
        req.body.publicLink === true,
        uploaded?.flyerUrl || existing.design_url,
        uploaded ? uploaded.flyerStoragePath : existing.design_storage_path,
        design ? String(design.originalName || 'flyer').slice(0, 255) : existing.design_name,
        width,
        height,
        JSON.stringify(cleanConfig(req.body.config || existing?.config || {}))
      ]
    );
    if (uploaded && existing?.design_storage_path) {
      deleteEventFlyer(existing.design_storage_path).catch((e) => console.error('Old flyer design cleanup failed:', e.message));
    }
    return res.json({ flyer: mapFlyer(result.rows[0]) });
  } catch (error) {
    if (uploaded?.flyerStoragePath) {
      deleteEventFlyer(uploaded.flyerStoragePath).catch((e) => console.error('Flyer design cleanup failed:', e.message));
    }
    return sendError(res, error, 'Could not save the flyer. Please try again.');
  }
};

// POST /api/pre-events/public/:slug/flyer/made  -> counts one flyer. No guest details are sent.
exports.countMade = async (req, res) => {
  try {
    await pool.query(
      `UPDATE pre_event_flyers f SET made_count = f.made_count + 1
         FROM pre_events pe WHERE pe.id = f.pre_event_id AND pe.slug = $1 AND f.enabled`,
      [req.params.slug]
    );
  } catch (error) {
    if (!isMissingTable(error)) console.error('Flyer count error:', error.message);
  }
  return res.status(204).end();
};

// For the public RSVP page: the flyer guests can make, or null. Never throws.
exports.getPublicFlyer = async (preEvent) => {
  try {
    const row = await getFlyerRow(preEvent.id);
    if (!row || !row.enabled) return null;
    const allowance = await getGuestAllowance(pool, preEvent);
    if (allowance.plan === 'free') return null;
    const { designUrl, width, height, config, publicLink } = mapFlyer(row);
    return { designUrl, width, height, config, publicLink };
  } catch (error) {
    if (!isMissingTable(error)) console.error('Public flyer check failed:', error.message);
    return null;
  }
};

// Storage clean-up when an RSVP page is deleted. Never throws.
exports.getDesignPath = async (preEventId) => {
  try { return (await getFlyerRow(preEventId))?.design_storage_path || null; } catch { return null; }
};

exports._internals = { cleanConfig };
