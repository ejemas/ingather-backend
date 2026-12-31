// Admin Links (Jan 2027): every personalized link, and removing one that is rude or pretends to be
// someone else. The event page itself stays open on its normal link.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { cleanName, isMissingTable, linkUrl } = require('../utils/eventLinks');
const { sendLinkRemovedEmail } = require('../utils/emailService');
const { displayName } = require('./adminOrgsController');

const PAGE_SIZE = 50;

// GET /api/admin/links?q=&page=1
const listLinks = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const search = String(req.query.q || '').trim().replace(/^(https?:\/\/)?(www\.)?ingather\.app\//i, '').slice(0, 120);
  const params = search ? [`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`] : [];
  try {
    const result = await pool.query(
      `SELECT l.name, l.is_current, l.created_at, pe.title, pe.slug, c.id AS church_id, c.church_name, c.branch_name, COUNT(*) OVER()::int AS total
         FROM event_links l JOIN churches c ON c.id = l.church_id LEFT JOIN pre_events pe ON pe.id = l.pre_event_id
        ${search ? 'WHERE (l.name ILIKE $1 OR pe.title ILIKE $1 OR c.church_name ILIKE $1 OR c.email ILIKE $1)' : ''}
        ORDER BY l.created_at DESC, l.name LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      params
    );
    return res.json({
      page,
      total: result.rows[0]?.total || 0,
      links: result.rows.map((row) => ({
        name: row.name, url: linkUrl(row.name), current: row.is_current, createdAt: row.created_at,
        eventTitle: row.title, slug: row.slug, organiserId: row.church_id, organiser: displayName(row)
      }))
    });
  } catch (error) {
    if (isMissingTable(error)) return res.json({ page: 1, total: 0, links: [] });
    console.error('Admin links failed:', error.message);
    return res.status(500).json({ error: 'Could not load links. Please try again.' });
  }
};

// POST /api/admin/links/:name/remove { block, reason }
const removeLink = async (req, res) => {
  const name = cleanName(req.params.name);
  const block = req.body?.block !== false;
  const reason = String(req.body?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!reason) return res.status(400).json({ error: 'Write a short reason. The organiser reads it.', field: 'reason' });
  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    // Blocked first, so nobody can take the name between the two steps.
    if (block) await client.query('INSERT INTO event_link_blocks (name, blocked_by) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [name, String(req.admin.name || '').slice(0, 120)]);
    const gone = (await client.query('DELETE FROM event_links WHERE name = $1 RETURNING church_id, pre_event_id', [name])).rows[0];
    if (!gone) {
      await client.query('ROLLBACK');
      open = false;
      return res.status(404).json({ error: 'That link is already gone. Refresh the page.' });
    }
    await client.query('COMMIT');
    open = false;
    const info = (await pool.query(
      'SELECT c.church_name, c.email, pe.title, pe.slug FROM churches c LEFT JOIN pre_events pe ON pe.id = $2 WHERE c.id = $1', [gone.church_id, gone.pre_event_id]
    )).rows[0];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Removed a personalized link', detail: `ingather.app/${name}, ${info?.church_name}${block ? ', name blocked' : ''}. ${reason}` });
    if (info?.email) {
      sendLinkRemovedEmail({ email: info.email, organizerName: info.church_name, name, eventTitle: info.title, slug: info.slug, reason })
        .catch((error) => console.error('Link removed email failed:', error.message || error));
    }
    return res.json({ removed: true, blocked: block });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (isMissingTable(error)) return res.status(503).json({ error: 'Run the admin update SQL file in Supabase first.' });
    console.error('Admin link remove failed:', error.message);
    return res.status(500).json({ error: 'Could not remove this link. Please try again.' });
  } finally {
    client.release();
  }
};

module.exports = { listLinks, removeLink };
