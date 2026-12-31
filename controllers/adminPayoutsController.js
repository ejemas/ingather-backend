// Admin Payouts (Dec 2026), owner only. Works out who is owed what each Monday. The owner sends the
// money from Nomba by hand, then marks it here; nothing on this page moves money.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const { sendTicketPayoutEmail, sendTicketRefundEmail, sendBankChangeEmails } = require('../utils/emailService');
const { suspendedIds, isSuspended } = require('../utils/suspension');
const { lagosTime, sendCsv } = require('../utils/adminCsv');
const { ticketError, ticketsReady, mondayStart, nextMonday, loadEventMoney, refundDueBy } = require('../utils/ticketSales');

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const naira = (value) => `\u20A6${Number(value || 0).toLocaleString('en-NG')}`;

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

const groupByOrganiser = (events) => {
  const groups = new Map();
  events.forEach((event) => {
    if (!groups.has(event.churchId)) groups.set(event.churchId, { churchId: event.churchId, due: 0, guestsPaid: 0, fees: 0, refunds: 0, theirs: 0, paid: 0, events: [] });
    const group = groups.get(event.churchId);
    group.due += event.due;
    // The sums behind the amount. Events already paid in full are left out, so the columns add up:
    // guestsPaid - fees - refunds = theirs, and theirs - paid - due = what is kept until the event ends.
    if (event.earned !== event.paid || event.due !== 0) {
      group.guestsPaid += event.guestsPaid;
      group.fees += event.feesBefore;
      group.refunds += event.refunded;
      group.theirs += event.earned;
      group.paid += event.paid;
      group.open = [...(group.open || []), event.preEventId];
    }
    if (event.due !== 0) group.events.push({ preEventId: event.preEventId, title: event.title, amount: event.due, final: event.finished, date: event.eventDate });
  });
  return groups;
};

// GET /api/admin/payouts
const getPayouts = async (req, res) => {
  try {
    if (!(await ticketsReady())) return res.json({ ready: false });
    const now = new Date();
    const salesBefore = mondayStart(now);
    const payday = nextMonday(now);
    const dueNow = groupByOrganiser(await loadEventMoney(pool, { salesBefore }));
    const upToNext = await loadEventMoney(pool, { salesBefore: payday });
    const dueNext = groupByOrganiser(upToNext);
    const ids = [...new Set([...dueNow.keys(), ...dueNext.keys()])];
    const people = ids.length ? (await pool.query(
      `SELECT c.id, c.church_name, c.email, b.bank_name, b.account_number, b.account_name, b.confirmed, b.contact_phone,
              EXISTS (SELECT 1 FROM ticket_bank_changes w WHERE w.church_id = c.id AND w.status = 'waiting') AS change_waiting,
              EXISTS (SELECT 1 FROM ticket_payouts p WHERE p.church_id = c.id AND p.undone_at IS NULL) AS paid_before
         FROM churches c LEFT JOIN ticket_bank_accounts b ON b.church_id = c.id WHERE c.id = ANY($1::int[])`,
      [ids]
    )).rows : [];
    const suspended = await suspendedIds();
    // Tickets sold, by type and what each guest paid, for the "how we got here" list.
    const lines = dueNow.size ? (await pool.query(
      `SELECT o.church_id, o.pre_event_id, MAX(COALESCE(pe.title, o.event_title)) AS title, i.tier_name, (i.organiser_share + i.fee)::int AS each, COUNT(*)::int AS n
         FROM ticket_orders o JOIN ticket_items i ON i.order_id = o.id LEFT JOIN pre_events pe ON pe.id = o.pre_event_id
        WHERE o.status = 'paid' AND o.total > 0 AND o.paid_at < $1 AND i.price > 0 AND o.church_id = ANY($2::int[])
        GROUP BY o.church_id, o.pre_event_id, i.tier_name, i.organiser_share + i.fee ORDER BY o.pre_event_id, i.tier_name`,
      [salesBefore, [...dueNow.keys()]]
    )).rows : [];
    const toRow = (group) => {
      const person = people.find((row) => row.id === group.churchId) || {};
      return {
        churchId: group.churchId,
        organiser: person.church_name || 'Organiser',
        email: person.email || '',
        amount: group.due,
        events: group.events,
        sums: { guestsPaid: group.guestsPaid, fees: group.fees, refunds: group.refunds, theirs: group.theirs, paid: group.paid, kept: group.theirs - group.paid - group.due },
        lines: lines.filter((line) => line.church_id === group.churchId && (group.open || []).includes(line.pre_event_id))
          .map((line) => ({ event: line.title, type: line.tier_name, count: line.n, each: line.each, total: line.n * line.each })),
        suspended: suspended.has(group.churchId),
        phone: person.contact_phone || '',
        bank: person.account_number ? {
          bankName: person.bank_name, accountNumber: person.account_number, accountName: person.account_name, confirmed: person.confirmed === true,
          firstPayout: !person.paid_before, changeWaiting: person.change_waiting === true
        } : null
      };
    };
    const list = (groups) => [...groups.values()].filter((group) => group.due > 0).map(toRow).sort((a, b) => b.amount - a.amount);

    const refunds = await pool.query(
      `SELECT r.*, o.reference, o.buyer_name, o.buyer_email, o.event_title, o.nomba_transaction_id, o.total, o.paid_at, c.church_name
         FROM ticket_refunds r JOIN ticket_orders o ON o.id = r.order_id JOIN churches c ON c.id = o.church_id
        WHERE r.status = 'to_send' ORDER BY r.created_at ASC LIMIT 200`
    );
    const recent = await pool.query(
      `SELECT p.*, c.church_name FROM ticket_payouts p JOIN churches c ON c.id = p.church_id
        WHERE p.undone_at IS NULL ORDER BY p.sent_at DESC, p.id DESC LIMIT 20`
    );
    const changes = await pool.query(
      `SELECT w.*, c.church_name, c.email, b.contact_phone, b.bank_name AS old_bank, b.account_number AS old_number, b.account_name AS old_name
         FROM ticket_bank_changes w JOIN churches c ON c.id = w.church_id LEFT JOIN ticket_bank_accounts b ON b.church_id = w.church_id
        WHERE w.status = 'waiting' ORDER BY w.ready_at ASC`
    );
    const everyone = list(dueNow);
    const now2 = everyone.filter((row) => !row.suspended);
    const paidOut = (await pool.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::int AS total FROM ticket_payouts WHERE undone_at IS NULL')).rows[0];
    const held = upToNext.reduce((sum, event) => sum + event.earned - event.paid, 0);
    return res.json({
      ready: true,
      salesBefore,
      payday,
      toPay: now2,
      onHold: everyone.filter((row) => row.suspended),
      paidTotal: paidOut.total,
      paidCount: paidOut.n,
      toPayTotal: now2.reduce((sum, row) => sum + row.amount, 0),
      next: list(dueNext),
      nextTotal: list(dueNext).reduce((sum, row) => sum + row.amount, 0),
      held,
      fees: upToNext.reduce((sum, event) => sum + event.fees, 0),
      refunds: refunds.rows.map((row) => ({
        id: row.id, reason: row.reason, amount: row.amount, tickets: row.ticket_count, createdAt: row.created_at, dueBy: refundDueBy(row.created_at), reference: row.reference,
        buyerName: row.buyer_name, buyerEmail: row.buyer_email, eventTitle: row.event_title, organiser: row.church_name,
        nombaTransactionId: row.nomba_transaction_id, orderTotal: row.total, paidAt: row.paid_at
      })),
      bankChanges: changes.rows.map((row) => ({
        id: row.id, organiser: row.church_name, email: row.email, phone: row.contact_phone || '', askedAt: row.created_at, readyAt: row.ready_at,
        canApprove: new Date(row.ready_at).getTime() <= Date.now(),
        from: { bankName: row.old_bank, accountNumber: row.old_number, accountName: row.old_name },
        to: { bankName: row.bank_name, accountNumber: row.account_number, accountName: row.account_name, confirmed: row.confirmed === true }
      })),
      refundsTotal: refunds.rows.reduce((sum, row) => sum + row.amount, 0),
      recent: recent.rows.map((row) => ({
        id: row.id, organiser: row.church_name, amount: row.amount, transferCharge: row.transfer_charge, bankName: row.bank_name,
        accountEnding: row.account_number.slice(-4), reference: row.reference, sentAt: row.sent_at, sentBy: row.sent_by
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load payouts.');
  }
};

// POST /api/admin/payouts { churchId, amount, transferCharge?, reference? }
// `amount` must be the figure the owner saw; if a refund changed it since, nothing is saved.
const markPaid = async (req, res) => {
  const client = await pool.connect();
  let open = false;
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const churchId = Number(req.body?.churchId);
    const amount = Number(req.body?.amount);
    const transferCharge = Number(req.body?.transferCharge || 0);
    if (!Number.isInteger(churchId) || !Number.isInteger(amount) || amount <= 0) throw ticketError(400, 'Refresh the page and try again.');
    if (!Number.isInteger(transferCharge) || transferCharge < 0 || transferCharge > 5000 || transferCharge >= amount) {
      throw ticketError(400, 'Type the transfer charge as a whole number, like 70.');
    }
    if (await isSuspended(churchId)) throw ticketError(409, 'This organiser is suspended, so their payout is held. Lift the suspension first.');
    await client.query('BEGIN');
    open = true;
    // Two clicks, or two people, can't record the same payout twice.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ticket-payouts'), $1)", [churchId]);
    const salesBefore = mondayStart();
    const events = await loadEventMoney(client, { salesBefore, churchId });
    const due = events.reduce((sum, event) => sum + event.due, 0);
    if (due !== amount) throw ticketError(409, `The amount has changed to ${naira(Math.max(0, due))} since you opened this page. Refresh before you mark it.`, 'CHANGED');
    const bank = (await client.query('SELECT * FROM ticket_bank_accounts WHERE church_id = $1', [churchId])).rows[0];
    if (!bank) throw ticketError(409, 'This organiser has not added a bank account yet.');
    if (req.body?.accountNumber && String(req.body.accountNumber) !== bank.account_number) {
      throw ticketError(409, 'Their bank account has changed since you opened this page. Refresh before you pay.', 'CHANGED');
    }
    const payout = (await client.query(
      `INSERT INTO ticket_payouts (church_id, sales_before, amount, transfer_charge, bank_name, account_number, account_name, reference, sent_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [churchId, salesBefore, amount, transferCharge, bank.bank_name, bank.account_number, bank.account_name,
        clip(req.body?.reference, 120) || null, clip(req.admin?.name, 120)]
    )).rows[0];
    for (const event of events.filter((entry) => entry.due !== 0)) {
      await client.query(
        'INSERT INTO ticket_payout_lines (payout_id, pre_event_id, event_title, amount) VALUES ($1, $2, $3, $4)',
        [payout.id, event.preEventId, event.title, event.due]
      );
    }
    await client.query('COMMIT');
    open = false;
    const person = (await pool.query('SELECT church_name, email FROM churches WHERE id = $1', [churchId])).rows[0];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Marked a payout as sent', detail: `${person.church_name}: ${naira(amount)}` });
    sendTicketPayoutEmail({
      email: person.email, organizerName: person.church_name, amount, transferCharge, bankName: bank.bank_name,
      accountEnding: bank.account_number.slice(-4), reference: payout.reference,
      events: events.filter((entry) => entry.due !== 0).map((entry) => ({ title: entry.title, amount: entry.due }))
    }).catch((error) => console.error('Payout email failed:', error.message || error));
    return res.json({ id: payout.id });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    return sendError(res, error, 'Could not save this payout. Please try again.');
  } finally {
    client.release();
  }
};

// POST /api/admin/payouts/:id/undo  -> for a payout marked by mistake. It goes back on the list.
const undoPayout = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const undone = (await pool.query(
      'UPDATE ticket_payouts SET undone_at = NOW() WHERE id = $1 AND undone_at IS NULL RETURNING *', [Number(req.params.id) || 0]
    )).rows[0];
    if (!undone) throw ticketError(404, 'That payout was not found, or was already undone.');
    const person = (await pool.query('SELECT church_name FROM churches WHERE id = $1', [undone.church_id])).rows[0];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Undid a payout', detail: `${person?.church_name}: ${naira(undone.amount)}` });
    return res.json({ ok: true });
  } catch (error) {
    return sendError(res, error, 'Could not undo this payout. Please try again.');
  }
};

// POST /api/admin/ticket-refunds/:id/sent { reference? }
const markRefundSent = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const refund = (await pool.query(
      `UPDATE ticket_refunds SET status = 'sent', sent_at = NOW(), sent_by = $2, sent_reference = $3
        WHERE id = $1 AND status = 'to_send' RETURNING *`,
      [Number(req.params.id) || 0, clip(req.admin?.name, 120), clip(req.body?.reference, 120) || null]
    )).rows[0];
    if (!refund) throw ticketError(404, 'That refund was not found, or was already marked as sent.');
    const order = (await pool.query('SELECT * FROM ticket_orders WHERE id = $1', [refund.order_id])).rows[0];
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Marked a refund as sent', detail: `${order.reference}: ${naira(refund.amount)}` });
    sendTicketRefundEmail({
      email: order.buyer_email, buyerName: order.buyer_name, eventTitle: order.event_title, amount: refund.amount,
      reference: order.reference, kind: 'sent'
    }).catch((error) => console.error('Refund email failed:', error.message || error));
    return res.json({ ok: true });
  } catch (error) {
    return sendError(res, error, 'Could not save this refund. Please try again.');
  }
};

// POST /api/admin/bank-changes/:id { approve: true|false }
// Approving needs the 3 working days to have passed. Declining can be done at any time.
const decideBankChange = async (req, res) => {
  const client = await pool.connect();
  let open = false;
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const approve = req.body?.approve === true;
    await client.query('BEGIN');
    open = true;
    const change = (await client.query(
      "SELECT * FROM ticket_bank_changes WHERE id = $1 AND status = 'waiting' FOR UPDATE", [Number(req.params.id) || 0]
    )).rows[0];
    if (!change) throw ticketError(404, 'That request was not found, or the organiser changed or cancelled it. Refresh the page.');
    if (approve && new Date(change.ready_at).getTime() > Date.now()) {
      throw ticketError(409, 'This change can only be approved after 3 working days.', 'TOO_EARLY');
    }
    await client.query('UPDATE ticket_bank_changes SET status = $2, decided_at = NOW(), decided_by = $3 WHERE id = $1',
      [change.id, approve ? 'approved' : 'declined', clip(req.admin?.name, 120)]);
    if (approve) {
      await client.query(
        `UPDATE ticket_bank_accounts SET bank_name = $2, bank_code = $3, account_number = $4, account_name = $5, confirmed = $6, changed_at = NOW()
          WHERE church_id = $1`,
        [change.church_id, change.bank_name, change.bank_code, change.account_number, change.account_name, change.confirmed]
      );
    }
    await client.query('COMMIT');
    open = false;
    const person = (await pool.query('SELECT church_name, email FROM churches WHERE id = $1', [change.church_id])).rows[0];
    await logAdminActivity({
      req, admin: req.admin, kind: 'change', action: approve ? 'Approved a bank account change' : 'Declined a bank account change',
      detail: `${person.church_name}: ${change.bank_name}, ending ${change.account_number.slice(-4)}`
    });
    sendBankChangeEmails({
      kind: approve ? 'approved' : 'declined', email: person.email, organizerName: person.church_name,
      bankName: change.bank_name, accountEnding: change.account_number.slice(-4), accountName: change.account_name
    }).catch((error) => console.error('Bank change email failed:', error.message || error));
    return res.json({ ok: true });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    return sendError(res, error, 'Could not save this decision. Please try again.');
  } finally {
    client.release();
  }
};

// GET /api/admin/payouts/export  -> every payout marked as sent, one row for each event
const exportPayouts = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const rows = (await pool.query(
      `SELECT p.id, p.sent_at, c.church_name, c.email, l.event_title, l.amount, p.transfer_charge, p.bank_name, p.account_number, p.account_name, p.reference, p.sent_by
         FROM ticket_payouts p JOIN churches c ON c.id = p.church_id JOIN ticket_payout_lines l ON l.payout_id = p.id
        WHERE p.undone_at IS NULL ORDER BY p.sent_at DESC, p.id DESC, l.id LIMIT 10000`
    )).rows;
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported payouts', detail: `${rows.length} rows` });
    return sendCsv(res, 'payouts',
      ['Payout', 'Sent (Nigeria time)', 'Organiser', 'Email', 'Event', 'Amount (NGN)', 'Transfer charge for the whole payout (NGN)', 'Bank', 'Account', 'Account name', 'Nomba reference', 'Sent by'],
      rows.map((row) => [row.id, lagosTime(row.sent_at), row.church_name, row.email, row.event_title, row.amount, row.transfer_charge, row.bank_name, `ending ${row.account_number.slice(-4)}`, row.account_name, row.reference, row.sent_by]));
  } catch (error) {
    return sendError(res, error, 'Could not export. Please try again.');
  }
};

const REFUND_WORDS = { organiser: 'Asked by organiser', sold_out: 'Tickets had sold out' };
const REFUNDS_FROM = `FROM ticket_refunds r JOIN ticket_orders o ON o.id = r.order_id JOIN churches c ON c.id = o.church_id LEFT JOIN pre_events pe ON pe.id = o.pre_event_id
  WHERE r.status = 'sent'`;
const REFUND_PAGE = 25;
const refundSearch = (value) => {
  const search = String(value || '').trim().slice(0, 120);
  return search
    ? { params: [`%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`], sql: ' AND (o.buyer_name ILIKE $1 OR o.buyer_email ILIKE $1 OR o.reference ILIKE $1 OR o.event_title ILIKE $1 OR pe.title ILIKE $1 OR c.church_name ILIKE $1)' }
    : { params: [], sql: '' };
};

// GET /api/admin/ticket-refunds?q=&page=1  -> refunds already sent
const listRefunds = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { params, sql } = refundSearch(req.query.q);
  try {
    if (!(await ticketsReady())) return res.json({ ready: false });
    const [rows, all] = await Promise.all([
      pool.query(`SELECT r.*, o.reference, o.buyer_name, o.buyer_email, COALESCE(pe.title, o.event_title) AS title, c.church_name ${REFUNDS_FROM}${sql}
        ORDER BY r.sent_at DESC, r.id DESC LIMIT ${REFUND_PAGE} OFFSET ${(page - 1) * REFUND_PAGE}`, params),
      pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(r.amount), 0)::int AS total, COUNT(DISTINCT LOWER(o.buyer_email))::int AS buyers ${REFUNDS_FROM}${sql}`, params)
    ]);
    return res.json({
      ready: true, page, total: all.rows[0].n, amount: all.rows[0].total, buyers: all.rows[0].buyers,
      refunds: rows.rows.map((row) => ({
        id: row.id, buyerName: row.buyer_name, buyerEmail: row.buyer_email, eventTitle: row.title, organiser: row.church_name, reference: row.reference,
        why: REFUND_WORDS[row.reason], amount: row.amount, tickets: row.ticket_count, askedAt: row.created_at, sentAt: row.sent_at, sentBy: row.sent_by, sentReference: row.sent_reference
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load refunds. Please try again.');
  }
};

// GET /api/admin/ticket-refunds/export
const exportRefunds = async (req, res) => {
  try {
    if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet.');
    const rows = (await pool.query(
      `SELECT r.*, o.reference, o.buyer_name, o.buyer_email, COALESCE(pe.title, o.event_title) AS title, c.church_name
         ${REFUNDS_FROM.replace("WHERE r.status = 'sent'", '')} ORDER BY r.created_at DESC, r.id DESC LIMIT 10000`
    )).rows;
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported refunds', detail: `${rows.length} rows` });
    return sendCsv(res, 'refunds',
      ['Buyer', 'Email', 'Event', 'Organiser', 'Order', 'Why', 'Amount (NGN)', 'Status', 'Asked for (Nigeria time)', 'Sent (Nigeria time)', 'Nomba reference', 'Sent by'],
      rows.map((row) => [row.buyer_name, row.buyer_email, row.title, row.church_name, row.reference, REFUND_WORDS[row.reason], row.amount,
        row.status === 'sent' ? 'Sent' : 'To send', lagosTime(row.created_at), lagosTime(row.sent_at), row.sent_reference, row.sent_by]));
  } catch (error) {
    return sendError(res, error, 'Could not export. Please try again.');
  }
};

module.exports = { exportPayouts, listRefunds, exportRefunds, getPayouts, markPaid, undoPayout, markRefundSent, decideBankChange };
