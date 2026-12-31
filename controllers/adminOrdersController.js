// Admin Ticket orders (Jan 2027), owners only: find a buyer, check their payment with Nomba, and send
// their tickets again.
const pool = require('../config/database');
const nomba = require('../utils/nomba');
const { logAdminActivity } = require('../utils/adminActivity');
const { ticketError, ticketsReady } = require('../utils/ticketSales');
const { lagosTime, sendCsv } = require('../utils/adminCsv');
const { displayName } = require('./adminOrgsController');
const tickets = require('./ticketController')._internals;
const preEvents = require('./preEventController');

const PAGE_SIZE = 25;
const EXPORT_LIMIT = 10000;
const TABS = ['all', 'paid', 'to_refund', 'refunded', 'unpaid'];

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code });
  if (error?.isNombaError) return res.status(502).json({ error: 'Nomba did not answer. Wait a minute and check again.' });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

const BASE = `
  WITH list AS (
    SELECT o.*, c.church_name, c.branch_name, c.email AS organiser_email, COALESCE(pe.title, o.event_title) AS title,
           COALESCE(o.paid_at, o.created_at) AS at, r.waiting, r.sent, r.refund_total, i.tickets,
           CASE WHEN o.status IN ('pending', 'expired') THEN 'unpaid'
                WHEN r.waiting > 0 THEN 'to_refund'
                WHEN r.sent > 0 THEN 'refunded'
                ELSE 'paid' END AS state
      FROM ticket_orders o JOIN churches c ON c.id = o.church_id LEFT JOIN pre_events pe ON pe.id = o.pre_event_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE status = 'to_send')::int AS waiting, COUNT(*) FILTER (WHERE status = 'sent')::int AS sent, COALESCE(SUM(amount), 0)::int AS refund_total
          FROM ticket_refunds WHERE order_id = o.id) r ON TRUE
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('name', t.tier_name, 'count', t.n) ORDER BY t.first) AS tickets
          FROM (SELECT tier_name, COUNT(*)::int AS n, MIN(position) AS first FROM ticket_items WHERE order_id = o.id GROUP BY tier_name) t) i ON TRUE
  )`;

const ticketWords = (list) => (list || []).map((item) => `${item.count} ${item.name}`).join(', ');

const mapOrder = (row) => ({
  id: row.id,
  reference: row.reference,
  buyerName: row.buyer_name,
  buyerEmail: row.buyer_email,
  eventTitle: row.title,
  organiser: displayName(row),
  tickets: ticketWords(row.tickets),
  total: row.total,
  state: row.state,
  at: row.at
});

const filters = (query) => {
  const params = [];
  const where = [];
  const search = String(query.q || '').trim().slice(0, 120);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(buyer_name ILIKE $1 OR buyer_email ILIKE $1 OR reference ILIKE $1 OR title ILIKE $1 OR church_name ILIKE $1
      OR nomba_transaction_id ILIKE $1 OR buyer_details->>'phoneNumber' ILIKE $1
      OR EXISTS (SELECT 1 FROM ticket_items g WHERE g.order_id = list.id AND g.guest_name ILIKE $1))`);
  }
  return { params, where, tab: TABS.includes(query.tab) ? query.tab : 'all' };
};
// "All" is every order that went through; people who left without paying have their own tab.
const tabWhere = (tab) => (tab === 'all' ? "state <> 'unpaid'" : `state = '${tab}'`);

// GET /api/admin/ticket-orders?tab=&q=&page=1
const listOrders = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { params, where, tab } = filters(req.query);
  try {
    if (!(await ticketsReady())) return res.json({ ready: false });
    const [rows, counts] = await Promise.all([
      pool.query(`${BASE} SELECT * FROM list WHERE ${[...where, tabWhere(tab)].join(' AND ')} ORDER BY at DESC, id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params),
      pool.query(`${BASE} SELECT state, COUNT(*)::int AS n FROM list ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY state`, params)
    ]);
    const by = Object.fromEntries(counts.rows.map((row) => [row.state, row.n]));
    const all = (by.paid || 0) + (by.to_refund || 0) + (by.refunded || 0);
    return res.json({
      ready: true, tab, page, total: tab === 'all' ? all : by[tab] || 0,
      counts: { all, paid: by.paid || 0, to_refund: by.to_refund || 0, refunded: by.refunded || 0, unpaid: by.unpaid || 0 },
      orders: rows.rows.map(mapOrder)
    });
  } catch (error) {
    return sendError(res, error, 'Could not load ticket orders. Please try again.');
  }
};

const STATE_WORDS = { paid: 'Paid', to_refund: 'To refund', refunded: 'Refunded', unpaid: 'Not paid' };

// GET /api/admin/ticket-orders/export
const exportOrders = async (req, res) => {
  const { params, where, tab } = filters(req.query);
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const rows = (await pool.query(`${BASE} SELECT * FROM list WHERE ${[...where, tabWhere(tab)].join(' AND ')} ORDER BY at DESC, id DESC LIMIT ${EXPORT_LIMIT}`, params)).rows;
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported ticket orders', detail: `${rows.length} rows (${tab})` });
    return sendCsv(res, `ticket-orders-${tab}`,
      ['Order', 'Buyer', 'Email', 'Event', 'Organiser', 'Tickets', 'Paid (NGN)', 'Refund (NGN)', 'Status', 'Date (Nigeria time)', 'Nomba number'],
      rows.map((row) => [row.reference, row.buyer_name, row.buyer_email, row.title, displayName(row), ticketWords(row.tickets),
        row.state === 'unpaid' ? 0 : row.total, row.refund_total, STATE_WORDS[row.state], lagosTime(row.at), row.nomba_transaction_id]));
  } catch (error) {
    return sendError(res, error, 'Could not export. Please try again.');
  }
};

const loadOrder = async (id) => {
  const row = (await pool.query(`${BASE} SELECT * FROM list WHERE id = $1`, [Number(id) || 0])).rows[0];
  if (!row) throw ticketError(404, 'Order not found.');
  const [items, refunds] = await Promise.all([
    pool.query(
      `SELECT i.position, i.tier_name, i.guest_name, i.price, i.fee, i.refunded_at, g.checkin_qr_sent_at, g.checked_in_at, g.status, g.id AS guest_id
         FROM ticket_items i LEFT JOIN pre_event_rsvps g ON g.id = i.rsvp_id WHERE i.order_id = $1 ORDER BY i.position`, [row.id]
    ),
    pool.query('SELECT * FROM ticket_refunds WHERE order_id = $1 ORDER BY created_at, id', [row.id])
  ]);
  const cameIn = (item) => item.status === 'checked_in' || Boolean(item.checked_in_at);
  return {
    row,
    items: items.rows,
    order: {
      ...mapOrder(row),
      organiserEmail: row.organiser_email,
      createdAt: row.created_at,
      paidAt: row.paid_at,
      lastCheckedAt: row.last_checked_at,
      guestFee: row.guest_fee,
      nombaTransaction: row.nomba_transaction_id,
      items: items.rows.map((item) => ({
        type: item.tier_name, guest: item.guest_name, price: item.price,
        state: item.refunded_at ? 'refunded' : cameIn(item) ? 'checked_in' : item.guest_id && item.checkin_qr_sent_at ? 'emailed' : 'not_emailed'
      })),
      refunds: refunds.rows.map((refund) => ({ amount: refund.amount, reason: refund.reason, askedAt: refund.created_at, sentAt: refund.sent_at })),
      canCheck: row.state === 'unpaid' && row.total > 0 && Boolean(row.checkout_link),
      canResend: row.status === 'paid' && items.rows.some((item) => item.guest_id && !item.refunded_at && !cameIn(item))
    }
  };
};

// GET /api/admin/ticket-orders/:id
const getOrder = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    return res.json({ order: (await loadOrder(req.params.id)).order });
  } catch (error) {
    return sendError(res, error, 'Could not load this order. Please try again.');
  }
};

// POST /api/admin/ticket-orders/:id/check  -> asks Nomba; tickets go out only if Nomba says it is paid
const checkOrder = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const { row } = await loadOrder(req.params.id);
    if (row.state === 'unpaid') {
      if (!nomba.isConfigured()) throw ticketError(503, 'Payments with Nomba are not set up on this server.');
      await tickets.confirmOrder(row.reference);
    }
    const { order } = await loadOrder(row.id);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Checked a ticket order with Nomba', detail: `${order.reference}: ${STATE_WORDS[order.state].toLowerCase()}` });
    return res.json({ order });
  } catch (error) {
    return sendError(res, error, 'Could not check this order. Please try again.');
  }
};

// POST /api/admin/ticket-orders/:id/resend  -> emails the QR tickets again, to the same addresses
const resendOrder = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const { row, items, order } = await loadOrder(req.params.id);
    if (!order.canResend) throw ticketError(409, 'There is no ticket to send again on this order.');
    const preEvent = (await pool.query('SELECT pe.*, c.church_name FROM pre_events pe JOIN churches c ON c.id = pe.church_id WHERE pe.id = $1', [row.pre_event_id])).rows[0];
    if (!preEvent) throw ticketError(409, 'This event page was deleted, so its tickets cannot be sent.');
    let sent = 0;
    let failed = 0;
    for (const item of items) {
      if (!item.guest_id || item.refunded_at || item.status === 'checked_in' || item.checked_in_at) continue;
      try {
        const guest = (await pool.query('SELECT * FROM pre_event_rsvps WHERE id = $1', [item.guest_id])).rows[0];
        const { emailResult } = await preEvents.sendAndRefreshRsvpQr(preEvent, guest, preEvents.generateRsvpCheckinToken());
        if (emailResult?.sent) sent += 1; else failed += 1;
      } catch (error) {
        failed += 1;
        console.error(`Ticket resend failed (guest ${item.guest_id}):`, error.message || error);
      }
    }
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Sent tickets again', detail: `${order.reference}: ${sent} sent${failed ? `, ${failed} not sent` : ''}` });
    if (!sent) throw ticketError(502, 'The tickets could not be emailed. Please try again in a few minutes.');
    return res.json({ sent, failed, to: order.buyerEmail });
  } catch (error) {
    return sendError(res, error, 'Could not send these tickets. Please try again.');
  }
};

module.exports = { listOrders, exportOrders, getOrder, checkOrder, resendOrder };
