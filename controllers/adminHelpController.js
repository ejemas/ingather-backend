// Admin Help: tickets organisers send from their dashboard, and the Ingather team's replies.
// Uses the same tables, reply email and "new reply" dot as the organiser Help page,
// so a reply sent here shows up in the organiser's Help page and in their inbox.
const pool = require('../config/database');
const { signHelpScreenshots } = require('../utils/helpStorage');
const { sendHelpReplyEmail } = require('../utils/emailService');
const { logAdminActivity } = require('../utils/adminActivity');

const PAGE_SIZE = 25;
const MESSAGE_MAX = 5000;

const TOPICS = {
  checkin: ['Check-in and QR codes', 'Check-in'],
  rsvp: ['RSVP pages and passes', 'RSVP pages'],
  account: ['Account and sign-in', 'Account'],
  extras: ['Flyers, gifts and sponsors', 'Flyers and gifts'],
  data: ['Reports and exports', 'Exports'],
  other: ['Something else', 'Other']
};

const TYPE_LABELS = {
  church: 'Church', communityGathering: 'Community', techMeetup: 'Tech meetup', conference: 'Conference',
  seminar: 'Seminar', bootcamp: 'Bootcamp', corporateEvent: 'Business', general: 'General event'
};

// Page tab -> ticket status
const TABS = { needs: ['waiting'], waiting: ['replied'], solved: ['solved'], all: ['waiting', 'replied', 'solved'] };
const ORDER = {
  // Urgent first, then whoever has waited longest.
  needs: 'ORDER BY t.is_urgent DESC, t.last_message_at ASC',
  waiting: 'ORDER BY t.last_message_at ASC',
  solved: 'ORDER BY t.solved_at DESC NULLS LAST, t.last_message_at DESC',
  all: 'ORDER BY t.last_message_at DESC'
};

const orgName = (row) => {
  const branch = String(row.branch_name || '').trim();
  return branch && branch.toLowerCase() !== 'main' && !String(row.church_name).toLowerCase().includes(branch.toLowerCase())
    ? `${row.church_name}, ${branch}`
    : row.church_name;
};

const parseNumber = (value) => {
  const n = Number.parseInt(String(value || '').replace(/^#/, ''), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const mapTicket = (row) => ({
  number: row.ticket_number,
  subject: row.subject,
  topic: row.topic,
  topicLabel: (TOPICS[row.topic] || TOPICS.other)[0],
  topicShort: (TOPICS[row.topic] || TOPICS.other)[1],
  org: orgName(row),
  orgId: row.church_id,
  eventTitle: row.event_title,
  urgent: row.is_urgent,
  status: row.status,
  unread: row.admin_unread,
  assignedId: row.assigned_admin_id,
  assignedName: row.assigned_admin_name,
  createdAt: row.created_at,
  lastMessageAt: row.last_message_at,
  solvedAt: row.solved_at
});

const filters = (query, adminId) => {
  const params = [];
  const where = [];
  const search = String(query.q || '').trim().slice(0, 120);
  if (search) {
    const number = parseNumber(search);
    params.push(`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const i = params.length;
    where.push(`(t.subject ILIKE $${i} OR c.church_name ILIKE $${i} OR COALESCE(t.event_title, '') ILIKE $${i}${number ? ` OR t.ticket_number = ${number}` : ''})`);
  }
  if (query.assigned === 'me') {
    params.push(adminId);
    where.push(`t.assigned_admin_id = $${params.length}`);
  } else if (query.assigned === 'nobody') {
    where.push('t.assigned_admin_id IS NULL');
  } else if (parseNumber(query.assigned)) {
    params.push(parseNumber(query.assigned));
    where.push(`t.assigned_admin_id = $${params.length}`);
  }
  return { params, where };
};

// GET /api/admin/help?tab=needs&q=&assigned=anyone|me|nobody|<id>&page=1
const listTickets = async (req, res) => {
  const tab = Object.prototype.hasOwnProperty.call(TABS, req.query.tab) ? req.query.tab : 'needs';
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { params, where } = filters(req.query, req.admin.id);
  const base = 'FROM help_tickets t JOIN churches c ON c.id = t.church_id';
  try {
    const listParams = [...params, TABS[tab]];
    const [rows, counts, stats, firstReply, topics, topOrgs, team] = await Promise.all([
      pool.query(
        `SELECT t.*, c.church_name, c.branch_name, COUNT(*) OVER()::int AS total ${base}
          WHERE ${[...where, `t.status = ANY($${listParams.length})`].join(' AND ')}
          ${ORDER[tab]} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        listParams
      ),
      pool.query(`SELECT t.status, COUNT(*)::int AS n ${base} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY t.status`, params),
      pool.query(`SELECT
          COUNT(*) FILTER (WHERE status = 'waiting')::int AS needs,
          COUNT(*) FILTER (WHERE status = 'replied')::int AS waiting_on,
          COUNT(*) FILTER (WHERE status = 'waiting' AND is_urgent)::int AS urgent,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS raised30,
          COUNT(DISTINCT church_id) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS orgs30,
          (SELECT COUNT(*) FROM churches)::int AS all_orgs
        FROM help_tickets`),
      // Time from a ticket being sent to the team's first reply, for tickets sent in the last 30 days.
      pool.query(`SELECT AVG(EXTRACT(EPOCH FROM (m.first_at - t.created_at)))::int AS seconds, COUNT(*)::int AS n
          FROM help_tickets t
          JOIN LATERAL (SELECT MIN(created_at) AS first_at FROM help_ticket_messages
                         WHERE ticket_id = t.id AND author_type = 'admin') m ON m.first_at IS NOT NULL
         WHERE t.created_at >= NOW() - INTERVAL '30 days'`),
      pool.query(`SELECT topic, COUNT(*)::int AS n FROM help_tickets WHERE created_at >= NOW() - INTERVAL '30 days' GROUP BY topic ORDER BY n DESC`),
      pool.query(`SELECT c.id, c.church_name, c.branch_name, COALESCE(c.organization_type, 'general') AS type, COUNT(*)::int AS n,
              (SELECT COUNT(*) FROM programs p WHERE p.church_id = c.id)::int AS events
            FROM help_tickets t JOIN churches c ON c.id = t.church_id
           WHERE t.created_at >= NOW() - INTERVAL '30 days'
           GROUP BY c.id ORDER BY n DESC, c.church_name LIMIT 5`),
      pool.query(`SELECT id, full_name FROM admin_users WHERE disabled_at IS NULL AND role IN ('owner', 'admin') ORDER BY full_name`)
    ]);
    const byStatus = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
    const s = stats.rows[0];
    return res.json({
      tab,
      page,
      pageSize: PAGE_SIZE,
      total: rows.rows[0]?.total || 0,
      tickets: rows.rows.map(mapTicket),
      counts: {
        needs: byStatus.waiting || 0,
        waiting: byStatus.replied || 0,
        solved: byStatus.solved || 0,
        all: (byStatus.waiting || 0) + (byStatus.replied || 0) + (byStatus.solved || 0)
      },
      stats: {
        open: s.needs + s.waiting_on,
        needs: s.needs,
        waitingOn: s.waiting_on,
        urgent: s.urgent,
        raised30: s.raised30,
        orgs30: s.orgs30,
        allOrgs: s.all_orgs,
        firstReplySeconds: firstReply.rows[0]?.n ? firstReply.rows[0].seconds : null,
        firstReplyCount: firstReply.rows[0]?.n || 0
      },
      topics: Object.keys(TOPICS).map((key) => ({
        key,
        label: TOPICS[key][0],
        short: TOPICS[key][1],
        count: topics.rows.find((r) => r.topic === key)?.n || 0
      })).sort((a, b) => b.count - a.count),
      topOrgs: topOrgs.rows.map((r) => ({ id: r.id, name: orgName(r), type: TYPE_LABELS[r.type] || 'General event', events: r.events, tickets: r.n })),
      team: team.rows.map((r) => ({ id: r.id, name: r.full_name }))
    });
  } catch (error) {
    console.error('Admin help list failed:', error.message);
    return res.status(500).json({ error: 'Could not load help tickets. Please try again.' });
  }
};

const loadTicket = async (db, number, lock = false) => {
  const result = await db.query(
    `SELECT t.*, c.church_name, c.branch_name, c.email AS org_email
       FROM help_tickets t JOIN churches c ON c.id = t.church_id
      WHERE t.ticket_number = $1 ${lock ? 'FOR UPDATE OF t' : ''}`,
    [number]
  );
  return result.rows[0] || null;
};

const detailPayload = async (ticket) => {
  const messages = await pool.query(
    'SELECT * FROM help_ticket_messages WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC',
    [ticket.id]
  );
  const links = await signHelpScreenshots(messages.rows.map((m) => m.attachment_path));
  return {
    ticket: { ...mapTicket(ticket), contactEmail: ticket.contact_email },
    messages: messages.rows.map((m) => ({
      id: m.id,
      author: m.author_type,
      authorName: m.author_type === 'admin' ? (m.author_name || 'Ingather team') : (m.author_name || orgName(ticket)),
      body: m.body,
      createdAt: m.created_at,
      screenshot: m.attachment_path ? { name: m.attachment_name || 'screenshot', url: links[m.attachment_path] || null } : null
    }))
  };
};

// GET /api/admin/help/:number  (opening a ticket clears its "new" mark for the team)
const getTicket = async (req, res) => {
  const number = parseNumber(req.params.number);
  if (!number) return res.status(404).json({ error: 'Ticket not found.' });
  try {
    const ticket = await loadTicket(pool, number);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (ticket.admin_unread) {
      await pool.query('UPDATE help_tickets SET admin_unread = FALSE WHERE id = $1', [ticket.id]);
      ticket.admin_unread = false;
    }
    return res.json(await detailPayload(ticket));
  } catch (error) {
    console.error('Admin help ticket failed:', error.message);
    return res.status(500).json({ error: 'Could not open this ticket. Please try again.' });
  }
};

// How the team's name appears to the organiser, e.g. "Maro from Ingather".
const signature = (admin) => `${String(admin.name || '').trim().split(/\s+/)[0] || 'Ingather'} from Ingather`;

// POST /api/admin/help/:number/reply { message, solve }
const replyToTicket = async (req, res) => {
  const number = parseNumber(req.params.number);
  const message = typeof req.body?.message === 'string' ? req.body.message.replace(/\r\n/g, '\n').trim() : '';
  const solve = req.body?.solve === true;
  if (!number) return res.status(404).json({ error: 'Ticket not found.' });
  if (!message) return res.status(400).json({ error: 'Write a reply first.' });
  if (message.length > MESSAGE_MAX) return res.status(400).json({ error: `Keep the reply under ${MESSAGE_MAX} characters.` });

  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    const ticket = await loadTicket(client, number, true);
    if (!ticket) {
      await client.query('ROLLBACK');
      open = false;
      return res.status(404).json({ error: 'Ticket not found.' });
    }
    const author = signature(req.admin);
    await client.query(
      `INSERT INTO help_ticket_messages (ticket_id, author_type, author_admin_id, author_name, body)
       VALUES ($1, 'admin', $2, $3, $4)`,
      [ticket.id, req.admin.id, author, message]
    );
    const updated = await client.query(
      `UPDATE help_tickets
          SET status = $2::varchar,
              solved_at = CASE WHEN $2::varchar = 'solved' THEN COALESCE(solved_at, NOW()) ELSE NULL END,
              organizer_unread = TRUE, admin_unread = FALSE,
              assigned_admin_id = COALESCE(assigned_admin_id, $3::int),
              assigned_admin_name = COALESCE(assigned_admin_name, $4::varchar),
              last_message_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [ticket.id, solve ? 'solved' : 'replied', req.admin.id, req.admin.name]
    );
    await client.query('COMMIT');
    open = false;

    const fresh = { ...ticket, ...updated.rows[0] };
    const email = await sendHelpReplyEmail({
      email: fresh.contact_email,
      organizerName: orgName(fresh),
      ticketNumber: fresh.ticket_number,
      subject: fresh.subject,
      adminName: author,
      reply: message
    }).catch((error) => ({ sent: false, reason: error.message }));

    await logAdminActivity({
      req,
      admin: req.admin,
      kind: 'change',
      action: solve ? 'Replied and solved a ticket' : 'Replied to a ticket',
      detail: `#${fresh.ticket_number} from ${orgName(fresh)}${email.sent ? '' : ', but the email did not send'}`
    });
    return res.status(201).json({ ...(await detailPayload(fresh)), emailSent: Boolean(email.sent) });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    console.error('Admin help reply failed:', error.message);
    return res.status(500).json({ error: 'Could not send the reply. Please try again.' });
  } finally {
    client.release();
  }
};

// POST /api/admin/help/:number/status { status: 'solved' | 'open' }
const setStatus = async (req, res) => {
  const number = parseNumber(req.params.number);
  const wanted = req.body?.status;
  if (!number) return res.status(404).json({ error: 'Ticket not found.' });
  if (!['solved', 'open'].includes(wanted)) return res.status(400).json({ error: 'Unknown status.' });
  try {
    const ticket = await loadTicket(pool, number);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    // Reopening puts it back in "Needs a reply" if the organiser wrote last, otherwise "Waiting on organiser".
    const updated = await pool.query(
      wanted === 'solved'
        ? `UPDATE help_tickets SET status = 'solved', solved_at = COALESCE(solved_at, NOW()), admin_unread = FALSE, updated_at = NOW() WHERE id = $1 RETURNING *`
        : `UPDATE help_tickets t SET status = CASE WHEN (SELECT author_type FROM help_ticket_messages WHERE ticket_id = t.id ORDER BY created_at DESC, id DESC LIMIT 1) = 'admin' THEN 'replied' ELSE 'waiting' END,
             solved_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [ticket.id]
    );
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: wanted === 'solved' ? 'Marked a ticket solved' : 'Reopened a ticket', detail: `#${ticket.ticket_number} from ${orgName(ticket)}` });
    return res.json(await detailPayload({ ...ticket, ...updated.rows[0] }));
  } catch (error) {
    console.error('Admin help status failed:', error.message);
    return res.status(500).json({ error: 'Could not update this ticket. Please try again.' });
  }
};

// POST /api/admin/help/:number/assign { adminId: number | null }
const assignTicket = async (req, res) => {
  const number = parseNumber(req.params.number);
  if (!number) return res.status(404).json({ error: 'Ticket not found.' });
  try {
    const ticket = await loadTicket(pool, number);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    let person = null;
    if (req.body?.adminId != null) {
      const found = await pool.query(
        `SELECT id, full_name FROM admin_users WHERE id = $1 AND disabled_at IS NULL AND role IN ('owner', 'admin')`,
        [parseNumber(req.body.adminId)]
      );
      if (!found.rows[0]) return res.status(400).json({ error: 'That person cannot take tickets.' });
      person = found.rows[0];
    }
    const updated = await pool.query(
      'UPDATE help_tickets SET assigned_admin_id = $2, assigned_admin_name = $3, updated_at = NOW() WHERE id = $1 RETURNING *',
      [ticket.id, person?.id || null, person?.full_name || null]
    );
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Assigned a ticket', detail: `#${ticket.ticket_number} to ${person ? person.full_name : 'nobody'}` });
    return res.json(await detailPayload({ ...ticket, ...updated.rows[0] }));
  } catch (error) {
    console.error('Admin help assign failed:', error.message);
    return res.status(500).json({ error: 'Could not assign this ticket. Please try again.' });
  }
};

module.exports = { listTickets, getTicket, replyToTicket, setStatus, assignTicket, signature };
