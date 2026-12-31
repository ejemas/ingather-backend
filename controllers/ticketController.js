// Ticket sales (Dec 2026). Guests pay on Nomba's page; tickets are only issued after Ingather has asked
// Nomba directly and Nomba confirmed the full amount. Prices and fees come from the server's own data.
// A ticket becomes a normal guest on the event page, so QR passes, scanning and exports work as before.
const crypto = require('crypto');
const pool = require('../config/database');
const { isSuspended } = require('../utils/suspension');
const nomba = require('../utils/nomba');
const preEvents = require('./preEventController');
const {
  sendTicketReceiptEmail, sendTicketRefundEmail, sendBankChangeEmails
} = require('../utils/emailService');
const { sanitizeTiers, hasPrice } = require('../utils/ticketTiers');
const { safeCheckGuestRoom } = require('../utils/billingPlans');
const { containsWebLink, NAME_LINK_MESSAGE, isEventOverHourlyCap, EVENT_BUSY_MESSAGE } = require('../utils/rsvpProtection');
const {
  MAX_PER_ORDER, HOLD_MINUTES, HOLD_GRACE_MINUTES, ticketError, priceTicket, nextMonday, finalPayoutDay,
  ticketsReady, getSettings, countByTier, hasPaidOrders, loadEventMoney, refundDueBy, bankChangeReadyAt
} = require('../utils/ticketSales');

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const TICKET_REF_PATTERN = /TKT-[23456789A-HJKMNP-Z]{12}/;
const CHECK_COOLDOWN_MS = 4000;
const MAX_EMAIL_ATTEMPTS = 5;
const MAX_FREE_PER_EMAIL = 10;

const newReference = () => `TKT-${Array.from(crypto.randomBytes(12), (byte) => REF_ALPHABET[byte % REF_ALPHABET.length]).join('')}`;
const naira = (value) => `\u20A6${Number(value || 0).toLocaleString('en-NG')}`;
const cleanName = (value) => String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 255);

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code });
  if (error?.isNombaError) {
    console.error('Nomba error (tickets):', error.message, error.details || '');
    return res.status(502).json({ error: error.message, code: 'NOMBA_UNAVAILABLE' });
  }
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

const requireReady = async () => {
  if (!(await ticketsReady())) throw ticketError(503, 'Ticket sales are not switched on yet. Please try again later.', 'TICKETS_OFF');
};

const inTransaction = async (work) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

const loadOwnedEvent = async (queryable, churchId, preEventId, { lock = false } = {}) => {
  const result = await queryable.query(
    `SELECT * FROM pre_events WHERE id = $1 AND church_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [preEventId, churchId]
  );
  if (!result.rows[0]) throw ticketError(404, 'Pre-event not found.');
  return result.rows[0];
};

// ---------- Buying ----------

// POST /api/tickets/public/:slug/orders
//   { items: [{ tierId, quantity }], formData: {...the buyer's answers}, guestNames: [...], replaces? }
// The first ticket is the buyer's; guestNames covers the others, in the order shown on the page.
exports.createOrder = async (req, res) => {
  try {
    await requireReady();
    const found = await pool.query(
      'SELECT pe.*, c.church_name FROM pre_events pe JOIN churches c ON c.id = pe.church_id WHERE pe.slug = $1',
      [req.params.slug]
    );
    const preEvent = found.rows[0];
    if (!preEvent) throw ticketError(404, 'Event page not found.');
    if (await isSuspended(preEvent.church_id)) throw ticketError(403, 'Ticket sales are paused for this event.', 'SALES_CLOSED');

    const body = req.body || {};
    const wanted = new Map();
    for (const item of Array.isArray(body.items) ? body.items.slice(0, 50) : []) {
      const quantity = Number(item?.quantity);
      if (!Number.isInteger(quantity) || quantity < 0) throw ticketError(400, 'Choose how many tickets you want.');
      if (quantity > 0) wanted.set(String(item.tierId), (wanted.get(String(item.tierId)) || 0) + quantity);
    }
    const count = [...wanted.values()].reduce((sum, quantity) => sum + quantity, 0);
    if (count === 0) throw ticketError(400, 'Choose at least one ticket.');
    if (count > MAX_PER_ORDER) throw ticketError(400, `You can buy up to ${MAX_PER_ORDER} tickets in one order.`);

    // The buyer answers the event's own form. A name is always needed on a ticket.
    let buyer;
    try {
      const config = preEvent.rsvp_field_config || {};
      buyer = preEvents.validateRsvpPayload(
        { ...(preEvent.rsvp_fields || {}), fullName: true },
        preEvent.custom_form_schema || [],
        body.formData || {},
        preEvent.virtual_attendance_enabled === true,
        { ...config, requiredFields: { ...(config.requiredFields || {}), fullName: true } }
      );
    } catch (error) {
      throw ticketError(400, error.message, 'CHECK_DETAILS');
    }
    const otherNames = (Array.isArray(body.guestNames) ? body.guestNames : []).map(cleanName);
    if (otherNames.length !== count - 1 || otherNames.some((name) => !name)) {
      throw ticketError(400, 'Type a name for each ticket.', 'CHECK_DETAILS');
    }
    if (otherNames.some(containsWebLink)) throw ticketError(400, NAME_LINK_MESSAGE, 'CHECK_DETAILS');

    const order = await inTransaction(async (client) => {
      // One buyer at a time per event, so the last ticket can't be sold twice.
      const locked = (await client.query('SELECT * FROM pre_events WHERE id = $1 FOR UPDATE', [preEvent.id])).rows[0];
      if (!locked) throw ticketError(404, 'Event page not found.');
      const settings = await getSettings(client, preEvent.id);
      if (!settings.selling) throw ticketError(409, 'This event is not selling tickets. Please refresh the page.', 'NOT_SELLING');
      if (locked.is_rsvp_active === false) throw ticketError(403, 'Ticket sales are paused for this event.', 'SALES_CLOSED');
      if (preEvents.getRsvpWindow(locked).ended) throw ticketError(403, 'Ticket sales have closed for this event.', 'SALES_CLOSED');

      // Someone who came back to change their tickets gives up the ones they were holding before.
      if (TICKET_REF_PATTERN.test(String(body.replaces || ''))) {
        await client.query(
          `UPDATE ticket_orders SET hold_until = NOW() - INTERVAL '1 hour'
            WHERE reference = $1 AND pre_event_id = $2 AND status = 'pending' AND LOWER(buyer_email) = $3`,
          [String(body.replaces), preEvent.id, buyer.emailAddress]
        );
      }

      const tiers = sanitizeTiers(locked.ticket_tiers);
      const counts = await countByTier(client, preEvent.id);
      const lines = [];
      for (const tier of tiers) {
        const quantity = wanted.get(tier.id);
        if (!quantity) continue;
        wanted.delete(tier.id);
        if (!hasPrice(tier) || !tier.onSale) throw ticketError(409, `${tier.name} tickets are not on sale.`, 'TICKETS_CHANGED');
        const taken = counts.get(tier.id) || { sold: 0, held: 0 };
        const left = Math.max(0, tier.quantity - taken.sold - taken.held);
        if (quantity > left) {
          throw ticketError(409, left === 0
            ? `${tier.name} tickets have just sold out.`
            : `Only ${left} ${tier.name} ${left === 1 ? 'ticket is' : 'tickets are'} left.`, 'TICKETS_CHANGED');
        }
        for (let i = 0; i < quantity; i += 1) lines.push({ tier, ...priceTicket(tier.price, settings.feePayer) });
      }
      if (wanted.size > 0) throw ticketError(409, 'The tickets have changed. Please choose again.', 'TICKETS_CHANGED');

      const subtotal = lines.reduce((sum, line) => sum + line.price, 0);
      const total = lines.reduce((sum, line) => sum + line.guestPays, 0);
      const free = lines.filter((line) => line.price === 0).length;
      if (total > 0 && !nomba.canSellTickets()) throw ticketError(503, 'Payments are not available yet. Please try again later.', 'PAYMENTS_OFF');
      if (free > 0) {
        // Free tickets follow the same limits as RSVPs: the plan, the hourly cap, and a cap per email.
        const room = await safeCheckGuestRoom(client, locked, free);
        if (!room.ok) throw ticketError(409, 'Free tickets for this event have run out.', 'TICKETS_CHANGED');
        if (total === 0 && await isEventOverHourlyCap(preEvent.id)) throw ticketError(429, EVENT_BUSY_MESSAGE, 'RSVP_BUSY');
        const already = await client.query(
          `SELECT COUNT(*)::int AS n FROM ticket_items i JOIN ticket_orders o ON o.id = i.order_id
            WHERE o.pre_event_id = $1 AND o.buyer_email = $2 AND o.status = 'paid' AND i.price = 0 AND i.refunded_at IS NULL`,
          [preEvent.id, buyer.emailAddress]
        );
        if (already.rows[0].n + free > MAX_FREE_PER_EMAIL) {
          throw ticketError(409, `Each email can have up to ${MAX_FREE_PER_EMAIL} free tickets. Check your inbox for the ones you already have.`);
        }
      }

      const inserted = await client.query(
        `INSERT INTO ticket_orders (reference, church_id, pre_event_id, event_title, event_starts_at, buyer_name, buyer_email,
           buyer_details, fee_payer, subtotal, guest_fee, total, hold_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, NOW() + INTERVAL '${HOLD_MINUTES} minutes')
         RETURNING *`,
        [newReference(), locked.church_id, locked.id, locked.title, locked.event_date, buyer.fullName, buyer.emailAddress,
          JSON.stringify(buyer), settings.feePayer, subtotal, total - subtotal, total]
      );
      const names = [buyer.fullName, ...otherNames];
      for (let i = 0; i < lines.length; i += 1) {
        const { tier, price, fee, organiserGets } = lines[i];
        await client.query(
          `INSERT INTO ticket_items (order_id, position, tier_id, tier_name, guest_name, price, fee, organiser_share)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [inserted.rows[0].id, i + 1, tier.id, tier.name, names[i], price, fee, organiserGets]
        );
      }
      return inserted.rows[0];
    });

    if (order.total === 0) {
      await issueTickets(order.reference, null);
      return res.status(201).json({ reference: order.reference, total: 0, status: 'paid' });
    }

    try {
      const checkout = await nomba.createCheckoutOrder({
        reference: order.reference,
        amount: order.total,
        customerEmail: order.buyer_email,
        allowedPaymentMethods: ['Card', 'Transfer'],
        callbackUrl: `${require('./billingController')._internals.siteFor(req)}/rsvp/${encodeURIComponent(preEvent.slug)}?order=${order.reference}`
      });
      await pool.query(
        'UPDATE ticket_orders SET checkout_link = $1, nomba_order_reference = $2 WHERE id = $3',
        [checkout.checkoutLink, checkout.nombaOrderReference, order.id]
      );
      return res.status(201).json({
        reference: order.reference, total: order.total, status: 'pending', checkoutLink: checkout.checkoutLink, holdUntil: order.hold_until
      });
    } catch (error) {
      // No payment page, so nothing can be paid: give the tickets back straight away.
      await pool.query("UPDATE ticket_orders SET status = 'expired' WHERE id = $1 AND status = 'pending' AND checkout_link IS NULL", [order.id]).catch(() => {});
      throw error;
    }
  } catch (error) {
    return sendError(res, error, 'Could not start your order. Please try again.');
  }
};

// Marks the order paid and adds each ticket holder to the guest list. Runs once per order, however many
// times it is called. `check` is Nomba's answer, or null for a free order.
const issueTickets = async (reference, check) => {
  const outcome = await inTransaction(async (client) => {
    const peek = (await client.query('SELECT pre_event_id FROM ticket_orders WHERE reference = $1', [reference])).rows[0];
    if (!peek) return { order: null };
    // Same lock order as createOrder: the event first, then the order.
    const preEvent = peek.pre_event_id
      ? (await client.query('SELECT * FROM pre_events WHERE id = $1 FOR UPDATE', [peek.pre_event_id])).rows[0]
      : null;
    const order = (await client.query('SELECT * FROM ticket_orders WHERE reference = $1 FOR UPDATE', [reference])).rows[0];
    if (order.status === 'paid' || order.status === 'refund_due') return { order };
    if (order.total > 0 && !check?.success) return { order };

    const items = (await client.query('SELECT * FROM ticket_items WHERE order_id = $1 ORDER BY position', [order.id])).rows;
    const tiers = sanitizeTiers(preEvent?.ticket_tiers);
    let fits = Boolean(preEvent);
    const stillHeld = order.status === 'pending'
      && Date.now() < new Date(order.hold_until).getTime() + HOLD_GRACE_MINUTES * 60000;
    if (fits && !stillHeld) {
      const counts = await countByTier(client, preEvent.id, { exceptOrderId: order.id });
      const need = new Map();
      items.forEach((item) => need.set(item.tier_id, (need.get(item.tier_id) || 0) + 1));
      for (const [tierId, quantity] of need) {
        const tier = tiers.find((entry) => entry.id === tierId);
        const taken = counts.get(tierId) || { sold: 0, held: 0 };
        if (tier && hasPrice(tier) && taken.sold + taken.held + quantity > tier.quantity) fits = false;
      }
    }

    const paidValues = [order.id, check?.amount ?? 0, check?.transactionId || null];
    if (!fits) {
      const updated = await client.query(
        `UPDATE ticket_orders SET status = 'refund_due', paid_at = NOW(), paid_amount = $2, nomba_transaction_id = $3
          WHERE id = $1 RETURNING *`,
        paidValues
      );
      await client.query(
        `INSERT INTO ticket_refunds (order_id, reason, amount, ticket_count) VALUES ($1, 'sold_out', $2, $3)`,
        [order.id, Math.round(Number(check?.amount) || order.total), items.length]
      );
      return { order: updated.rows[0], soldOut: true };
    }

    const updated = await client.query(
      `UPDATE ticket_orders SET status = 'paid', paid_at = NOW(), paid_amount = $2, nomba_transaction_id = $3
        WHERE id = $1 RETURNING *`,
      paidValues
    );
    const buyer = order.buyer_details || {};
    for (const item of items) {
      const isBuyer = item.position === 1;
      const tierName = tiers.find((tier) => tier.id === item.tier_id)?.name || item.tier_name;
      const add = (email) => client.query(
        `INSERT INTO pre_event_rsvps (
           pre_event_id, email_address, full_name, phone_number, school, link_url, textarea_response, organization, ticket_type,
           address, first_timer, department, fellowship, age, sex, custom_answers, attendance_mode, status, registration_type,
           registration_source, ticket_tier, ticket_item_id, ticket_email, ticket_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,'pre_registered','rsvp','public',$18,$19,$20,$21)
         ON CONFLICT (pre_event_id, email_address) DO NOTHING RETURNING id`,
        [preEvent.id, email, item.guest_name,
          ...(isBuyer
            ? [buyer.phoneNumber, buyer.school, buyer.linkUrl, buyer.textareaResponse, buyer.organization, buyer.ticketType,
              buyer.address, Boolean(buyer.firstTimer), buyer.department, buyer.fellowship, buyer.age, buyer.sex,
              JSON.stringify(buyer.customAnswers || {})]
            : [null, null, null, null, null, null, null, false, null, null, null, null, '{}']),
          buyer.attendanceMode || null, tierName, item.id, order.buyer_email, item.price]
      );
      // The guest list allows each email once per event. The buyer's own ticket uses their email when it is
      // free; every other ticket gets an address of its own that is never shown or emailed (ticket_email is).
      let row = isBuyer ? (await add(order.buyer_email)).rows[0] : null;
      if (!row) row = (await add(`${order.reference.toLowerCase()}-${item.position}@tickets.ingather.app`)).rows[0];
      if (!row) throw new Error(`Could not add ticket ${item.position} of ${order.reference} to the guest list.`);
      await client.query('UPDATE ticket_items SET rsvp_id = $1 WHERE id = $2', [row.id, item.id]);
    }
    return { order: updated.rows[0], issued: true };
  });

  // Emails go out after everything is saved. They never undo a confirmed payment.
  if (outcome.issued) {
    outcome.emails = deliverOrder(outcome.order.id).catch((error) => console.error(`Ticket emails for ${reference} failed:`, error.message || error));
  }
  if (outcome.soldOut) {
    sendTicketRefundEmail({
      email: outcome.order.buyer_email, buyerName: outcome.order.buyer_name, eventTitle: outcome.order.event_title,
      amount: outcome.order.paid_amount, reference, kind: 'sold_out'
    }).catch((error) => console.error('Refund email failed:', error.message || error));
  }
  return outcome.order;
};

// Emails every QR ticket in an order, then the receipt. Tickets that already went out are skipped, so this
// can safely be tried again.
const deliverOrder = async (orderId) => {
  const claimed = await pool.query(
    `UPDATE ticket_orders SET email_attempts = email_attempts + 1, email_tried_at = NOW()
      WHERE id = $1 AND status = 'paid' AND emailed_at IS NULL AND email_attempts < ${MAX_EMAIL_ATTEMPTS}
        AND (email_tried_at IS NULL OR email_tried_at < NOW() - INTERVAL '3 minutes')
      RETURNING *`,
    [orderId]
  );
  const order = claimed.rows[0];
  if (!order || !order.pre_event_id) return;
  const preEvent = (await pool.query(
    'SELECT pe.*, c.church_name FROM pre_events pe JOIN churches c ON c.id = pe.church_id WHERE pe.id = $1',
    [order.pre_event_id]
  )).rows[0];
  if (!preEvent) return;
  const guests = (await pool.query(
    `SELECT per.* FROM ticket_items i JOIN pre_event_rsvps per ON per.id = i.rsvp_id
      WHERE i.order_id = $1 ORDER BY i.position`,
    [order.id]
  )).rows;
  let allSent = true;
  for (const guest of guests) {
    if (guest.checkin_qr_sent_at) continue;
    try {
      const { emailResult } = await preEvents.sendAndRefreshRsvpQr(preEvent, guest, preEvents.generateRsvpCheckinToken());
      if (!emailResult?.sent) allSent = false;
    } catch (error) {
      allSent = false;
      console.error(`Ticket email failed (guest ${guest.id}):`, error.message || error);
    }
  }
  if (order.email_attempts === 1) {
    const items = (await pool.query(
      `SELECT tier_name, price, COUNT(*)::int AS quantity FROM ticket_items WHERE order_id = $1
        GROUP BY tier_name, price ORDER BY MIN(position)`,
      [order.id]
    )).rows;
    if (order.total > 0) {
      await sendTicketReceiptEmail({
        email: order.buyer_email, buyerName: order.buyer_name, eventTitle: preEvent.title, organizerName: preEvent.church_name,
        items: items.map((item) => ({ name: item.tier_name, quantity: item.quantity, amount: item.price * item.quantity })),
        guestFee: order.guest_fee, total: order.total, reference: order.reference, paidAt: order.paid_at
      });
    }
  }
  if (allSent) await pool.query('UPDATE ticket_orders SET emailed_at = NOW() WHERE id = $1', [order.id]);
};

// Asks Nomba about an order and issues the tickets if it is paid in full.
const confirmOrder = async (reference) => {
  if (!(await ticketsReady())) return null;
  const order = (await pool.query('SELECT * FROM ticket_orders WHERE reference = $1', [reference])).rows[0];
  if (!order || order.status === 'paid' || order.status === 'refund_due' || !order.checkout_link) return order || null;
  const check = await nomba.verifyByReference(reference);
  // A declined card is not the end: the same payment page can be tried again, so the order stays open.
  await pool.query('UPDATE ticket_orders SET last_checked_at = NOW(), last_attempt_failed = $2 WHERE id = $1', [order.id, Boolean(check.found && check.failed)]);
  const paidInFull = check.success
    && (!check.orderReference || check.orderReference === reference)
    && check.amount !== null && check.amount + 0.005 >= order.total;
  if (!paidInFull) {
    if (check.success) console.error(`Ticket order ${reference}: Nomba reports success but amount ${check.amount} < ${order.total}.`);
    return { ...order, last_attempt_failed: Boolean(check.found && check.failed) };
  }
  return issueTickets(reference, check);
};

const publicOrder = async (order) => {
  const items = (await pool.query('SELECT guest_name, tier_id, tier_name, refunded_at FROM ticket_items WHERE order_id = $1 ORDER BY position', [order.id])).rows;
  const page = order.pre_event_id
    ? (await pool.query('SELECT slug, ticket_tiers FROM pre_events WHERE id = $1', [order.pre_event_id])).rows[0]
    : null;
  const tiers = sanitizeTiers(page?.ticket_tiers);
  return {
    reference: order.reference,
    slug: page?.slug || null,
    status: order.status,
    eventTitle: order.event_title,
    buyerName: order.buyer_name,
    buyerEmail: order.buyer_email,
    total: order.total,
    holdUntil: order.hold_until,
    holdEnded: Date.now() > new Date(order.hold_until).getTime(),
    attemptFailed: order.status === 'pending' && order.last_attempt_failed === true,
    checkoutLink: order.status === 'pending' && Date.now() < new Date(order.hold_until).getTime() ? order.checkout_link : null,
    tickets: items.filter((item) => !item.refunded_at).map((item) => {
      const tier = tiers.find((entry) => entry.id === item.tier_id);
      return { guestName: item.guest_name, tierName: tier?.name || item.tier_name, color: tier?.color || 'grey' };
    })
  };
};

// GET /api/tickets/public/orders/:reference  -> what the buyer sees after paying.
exports.getOrder = async (req, res) => {
  try {
    await requireReady();
    const reference = String(req.params.reference || '');
    if (!new RegExp(`^${TICKET_REF_PATTERN.source}$`).test(reference)) throw ticketError(404, 'Order not found.');
    let order = (await pool.query('SELECT * FROM ticket_orders WHERE reference = $1', [reference])).rows[0];
    if (!order) throw ticketError(404, 'Order not found.');
    const recent = order.last_checked_at && Date.now() - new Date(order.last_checked_at).getTime() < CHECK_COOLDOWN_MS;
    if (order.status === 'pending' && !recent) {
      try {
        order = (await confirmOrder(reference)) || order;
      } catch (error) {
        if (!error.isNombaError) throw error;
        console.error(`Ticket order check ${reference}:`, error.message);
      }
    }
    return res.json({ order: await publicOrder(order) });
  } catch (error) {
    return sendError(res, error, 'Could not check your order. Please try again.');
  }
};

// Every minute: confirm payments whose buyer never came back, retry ticket emails that did not go out, and
// close orders nobody paid for.
const runTicketChecks = async () => {
  if (!(await ticketsReady())) return;
  if (nomba.isConfigured()) {
    const due = await pool.query(
      `SELECT reference FROM ticket_orders
        WHERE status = 'pending' AND checkout_link IS NOT NULL AND created_at > NOW() - INTERVAL '48 hours'
          AND (last_checked_at IS NULL OR last_checked_at < NOW() - CASE
            WHEN created_at > NOW() - INTERVAL '1 hour' THEN INTERVAL '1 minute'
            WHEN created_at > NOW() - INTERVAL '24 hours' THEN INTERVAL '10 minutes'
            ELSE INTERVAL '1 hour' END)
        ORDER BY last_checked_at ASC NULLS FIRST LIMIT 40`
    );
    for (const { reference } of due.rows) {
      try { await confirmOrder(reference); } catch (error) { console.error(`Ticket order check ${reference} failed:`, error.message || error); }
    }
  }
  await pool.query("UPDATE ticket_orders SET status = 'expired' WHERE status = 'pending' AND created_at < NOW() - INTERVAL '49 hours'");
  const unsent = await pool.query(
    `SELECT id FROM ticket_orders
      WHERE status = 'paid' AND emailed_at IS NULL AND email_attempts < ${MAX_EMAIL_ATTEMPTS}
        AND paid_at > NOW() - INTERVAL '24 hours' AND paid_at < NOW() - INTERVAL '3 minutes'
        AND (email_tried_at IS NULL OR email_tried_at < NOW() - INTERVAL '3 minutes')
      ORDER BY paid_at LIMIT 10`
  );
  for (const { id } of unsent.rows) {
    try { await deliverOrder(id); } catch (error) { console.error(`Ticket emails for order ${id} failed:`, error.message || error); }
  }
};

let timer = null;
let running = false;
exports.startTicketChecks = () => {
  if (timer || process.env.NODE_ENV === 'test') return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await runTicketChecks(); } catch (error) { console.error('Ticket checks error:', error.message || error); } finally { running = false; }
  }, 60 * 1000);
  if (timer.unref) timer.unref();
};

// ---------- The organiser's event page ----------

const FALLBACK_BANKS = [
  'Access Bank', 'Citibank Nigeria', 'Ecobank Nigeria', 'Fidelity Bank', 'First Bank of Nigeria', 'First City Monument Bank (FCMB)',
  'Globus Bank', 'Guaranty Trust Bank (GTBank)', 'Jaiz Bank', 'Keystone Bank', 'Kuda Bank', 'Moniepoint', 'Nomba', 'OPay', 'PalmPay',
  'Parallex Bank', 'Polaris Bank', 'PremiumTrust Bank', 'Providus Bank', 'Stanbic IBTC Bank', 'Standard Chartered Bank', 'Sterling Bank',
  'SunTrust Bank', 'Taj Bank', 'Titan Trust Bank', 'Union Bank of Nigeria', 'United Bank for Africa (UBA)', 'Unity Bank', 'VFD Microfinance Bank',
  'Wema Bank (ALAT)', 'Zenith Bank'
];

const mapBank = (row) => (row ? {
  bankName: row.bank_name, bankCode: row.bank_code || null, accountName: row.account_name,
  accountEnding: row.account_number.slice(-4), confirmed: row.confirmed === true,
  ...(row.contact_phone ? { phoneEnding: row.contact_phone.slice(-4) } : {})
} : null);
// The account in use, plus `change`: a new account that is still waiting for approval.
const loadBank = async (churchId) => {
  const current = (await pool.query('SELECT * FROM ticket_bank_accounts WHERE church_id = $1', [churchId])).rows[0];
  if (!current) return null;
  const waiting = (await pool.query("SELECT * FROM ticket_bank_changes WHERE church_id = $1 AND status = 'waiting'", [churchId])).rows[0];
  return { ...mapBank(current), change: waiting ? { ...mapBank(waiting), askedAt: waiting.created_at, readyAt: waiting.ready_at } : null };
};

const buildSetup = async (preEvent) => {
  const settings = await getSettings(pool, preEvent.id);
  const counts = await countByTier(pool, preEvent.id);
  const totals = (await pool.query(
    `SELECT COUNT(*) FILTER (WHERE i.refunded_at IS NULL)::int AS sold,
            COUNT(*) FILTER (WHERE i.refunded_at IS NOT NULL)::int AS refunded,
            COALESCE(SUM(i.price) FILTER (WHERE i.refunded_at IS NULL), 0)::int AS sales
       FROM ticket_orders o JOIN ticket_items i ON i.order_id = o.id
      WHERE o.pre_event_id = $1 AND o.status = 'paid'`,
    [preEvent.id]
  )).rows[0];
  const tiers = sanitizeTiers(preEvent.ticket_tiers);
  return {
    ready: true,
    paymentsReady: nomba.canSellTickets(),
    selling: settings.selling,
    feePayer: settings.feePayer,
    locked: await hasPaidOrders(pool, preEvent.id),
    tiers: tiers.filter(hasPrice).map((tier) => ({
      id: tier.id,
      ...priceTicket(tier.price, settings.feePayer),
      quantity: tier.quantity,
      onSale: tier.onSale,
      sold: counts.get(tier.id)?.sold || 0,
      held: counts.get(tier.id)?.held || 0
    })),
    totals: { ...totals, available: tiers.filter(hasPrice).reduce((sum, tier) => sum + tier.quantity, 0) },
    bank: await loadBank(preEvent.church_id),
    finalPayoutDay: finalPayoutDay(preEvent.event_date)
  };
};

// GET /api/tickets/status  -> can this organiser sell tickets yet? Used by the Create page.
exports.getStatus = async (req, res) => res.json({ ready: (await ticketsReady()) && nomba.canSellTickets() });

// GET /api/tickets/events/:id
exports.getSetup = async (req, res) => {
  try {
    if (!(await ticketsReady())) return res.json({ ready: false });
    return res.json(await buildSetup(await loadOwnedEvent(pool, req.churchId, req.params.id)));
  } catch (error) {
    return sendError(res, error, 'Could not load ticket sales.');
  }
};

// Used here and when an event page is created with tickets.
const saveSettings = async (client, preEvent, { selling, feePayer }) => {
  const current = await getSettings(client, preEvent.id);
  const next = {
    selling: typeof selling === 'boolean' ? selling : current.selling,
    feePayer: ['guest', 'organiser'].includes(feePayer) ? feePayer : current.feePayer
  };
  if (next.selling && !current.selling) {
    const priced = sanitizeTiers(preEvent.ticket_tiers).filter(hasPrice);
    if (priced.length === 0) throw ticketError(400, 'Add a ticket type with a price first.');
    if (priced.some((tier) => tier.price > 0) && !nomba.canSellTickets()) throw ticketError(503, 'Payments are not available yet. Please try again later.', 'PAYMENTS_OFF');
    const picker = await client.query("SELECT to_regclass('public.pre_event_city_pickers') AS found");
    if (picker.rows[0].found) {
      const on = await client.query('SELECT 1 FROM pre_event_city_pickers WHERE pre_event_id = $1 AND enabled', [preEvent.id]);
      if (on.rows[0]) throw ticketError(409, 'This page sends guests to your cities. Sell tickets on each city\'s own page instead.');
    }
  }
  if (!next.selling && current.selling && await hasPaidOrders(client, preEvent.id)) {
    throw ticketError(409, 'You\'ve already sold tickets for this event, so it can\'t go back to free RSVPs. Use Pause sales at the top of the page instead.');
  }
  await client.query(
    `INSERT INTO ticket_settings (pre_event_id, selling, fee_payer) VALUES ($1, $2, $3)
     ON CONFLICT (pre_event_id) DO UPDATE SET selling = EXCLUDED.selling, fee_payer = EXCLUDED.fee_payer, updated_at = NOW()`,
    [preEvent.id, next.selling, next.feePayer]
  );
};

// PUT /api/tickets/events/:id/settings { selling?, feePayer? }
exports.updateSettings = async (req, res) => {
  try {
    await requireReady();
    const preEvent = await inTransaction(async (client) => {
      const row = await loadOwnedEvent(client, req.churchId, req.params.id, { lock: true });
      await saveSettings(client, row, req.body || {});
      return row;
    });
    return res.json(await buildSetup(preEvent));
  } catch (error) {
    return sendError(res, error, 'Could not save your ticket settings. Please try again.');
  }
};

// GET /api/tickets/banks. Falls back to a plain list of names if Nomba's list can't be reached.
exports.getBanks = async (req, res) => {
  try {
    return res.json({ banks: await nomba.listBanks() });
  } catch (error) {
    console.warn('Bank list from Nomba not available:', error.message);
    return res.json({ banks: FALLBACK_BANKS.map((name) => ({ code: null, name })) });
  }
};

const confirmAccountName = async ({ bankCode, accountNumber }) => {
  if (!bankCode) return null;
  try {
    return (await nomba.lookupAccountName({ bankCode, accountNumber })).slice(0, 160);
  } catch (error) {
    console.warn('Account name check not available:', error.message);
    return null;
  }
};
const readAccount = (body) => {
  const accountNumber = String(body?.accountNumber || '').replace(/\D/g, '');
  const bankCode = String(body?.bankCode || '').trim().slice(0, 20) || null;
  if (accountNumber.length !== 10) throw ticketError(400, 'Type the 10-digit account number.', 'accountNumber');
  return { accountNumber, bankCode };
};

// POST /api/tickets/bank/lookup { bankCode, accountNumber } -> { accountName | null }
exports.lookupBank = async (req, res) => {
  try {
    return res.json({ accountName: await confirmAccountName(readAccount(req.body)) });
  } catch (error) {
    return sendError(res, error, 'Could not check this account.');
  }
};

// PUT /api/tickets/bank { bankName, bankCode, accountNumber, accountName }
exports.saveBank = async (req, res) => {
  try {
    await requireReady();
    const { accountNumber, bankCode } = readAccount(req.body);
    const bankName = cleanName(req.body?.bankName).slice(0, 120);
    if (!bankName) throw ticketError(400, 'Choose your bank.', 'bankName');
    const confirmedName = await confirmAccountName({ bankCode, accountNumber });
    const accountName = confirmedName || cleanName(req.body?.accountName).slice(0, 160);
    if (!accountName) throw ticketError(400, 'Type the name on the account.', 'accountName');
    const values = [req.churchId, bankName, bankCode, accountNumber, accountName, Boolean(confirmedName)];
    const hasAccount = (await pool.query('SELECT 1 FROM ticket_bank_accounts WHERE church_id = $1', [req.churchId])).rows.length > 0;
    const phone = String(req.body?.phone || '').replace(/[\s().-]/g, '');
    if (!hasAccount && !/^\+?\d{10,15}$/.test(phone)) throw ticketError(400, 'Type a phone number we can call you on.', 'phone');
    // The first account is used straight away. DO NOTHING means a second one can never replace it here.
    const first = await pool.query(
      `INSERT INTO ticket_bank_accounts (church_id, bank_name, bank_code, account_number, account_name, confirmed, contact_phone)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (church_id) DO NOTHING RETURNING church_id`,
      [...values, phone || null]
    );
    if (first.rows.length > 0) return res.json({ bank: await loadBank(req.churchId), waiting: false });

    // Any later account waits for the Ingather team to call the organiser and approve it.
    const readyAt = bankChangeReadyAt();
    await inTransaction(async (client) => {
      const current = (await client.query('SELECT * FROM ticket_bank_accounts WHERE church_id = $1 FOR UPDATE', [req.churchId])).rows[0];
      if (current.account_number === accountNumber && current.bank_name === bankName) {
        throw ticketError(409, 'This is already the account we pay you into.', 'accountNumber');
      }
      await client.query(
        "UPDATE ticket_bank_changes SET status = 'cancelled', decided_at = NOW() WHERE church_id = $1 AND status = 'waiting'",
        [req.churchId]
      );
      await client.query(
        `INSERT INTO ticket_bank_changes (church_id, bank_name, bank_code, account_number, account_name, confirmed, ready_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [...values, readyAt]
      );
    });
    const owner = (await pool.query('SELECT church_name, email FROM churches WHERE id = $1', [req.churchId])).rows[0];
    const bank = await loadBank(req.churchId);
    sendBankChangeEmails({
      kind: 'asked', email: owner.email, organizerName: owner.church_name, readyAt, bankName, accountEnding: accountNumber.slice(-4), accountName,
      oldBankName: bank.bankName, oldAccountEnding: bank.accountEnding,
      phone: (await pool.query('SELECT contact_phone FROM ticket_bank_accounts WHERE church_id = $1', [req.churchId])).rows[0]?.contact_phone
    }).catch((error) => console.error('Bank change email failed:', error.message || error));
    return res.json({ bank, waiting: true });
  } catch (error) {
    return sendError(res, error, 'Could not save your bank account. Please try again.');
  }
};

// GET /api/tickets/events/:id/sales?limit=&offset=
exports.getSales = async (req, res) => {
  try {
    await requireReady();
    const preEvent = await loadOwnedEvent(pool, req.churchId, req.params.id);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 5000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const payday = nextMonday();
    const [money] = await loadEventMoney(pool, { salesBefore: payday, preEventId: preEvent.id });
    const orders = await pool.query(
      `SELECT o.*, COUNT(*) OVER ()::int AS total_orders FROM ticket_orders o
        WHERE o.pre_event_id = $1 AND o.status = 'paid' ORDER BY o.paid_at DESC, o.id DESC LIMIT $2 OFFSET $3`,
      [preEvent.id, limit, offset]
    );
    const items = orders.rows.length ? (await pool.query(
      `SELECT i.*, per.status AS guest_status FROM ticket_items i LEFT JOIN pre_event_rsvps per ON per.id = i.rsvp_id
        WHERE i.order_id = ANY($1::int[]) ORDER BY i.order_id, i.position`,
      [orders.rows.map((row) => row.id)]
    )).rows : [];
    const refunds = orders.rows.length ? (await pool.query(
      'SELECT order_id, amount, status FROM ticket_refunds WHERE order_id = ANY($1::int[])', [orders.rows.map((row) => row.id)]
    )).rows : [];
    const payouts = await pool.query(
      `SELECT p.id, p.sent_at, p.bank_name, p.account_number, p.transfer_charge, p.amount AS total, l.amount
         FROM ticket_payouts p JOIN ticket_payout_lines l ON l.payout_id = p.id
        WHERE l.pre_event_id = $1 AND p.undone_at IS NULL ORDER BY p.sent_at DESC`,
      [preEvent.id]
    );
    const setup = await buildSetup(preEvent);
    const earned = money?.earned || 0;
    const paid = money?.paid || 0;
    const due = Math.max(0, money?.due || 0);
    const paidRefunds = (await pool.query(
      `SELECT COALESCE(SUM(r.amount), 0)::int AS amount FROM ticket_refunds r JOIN ticket_orders o ON o.id = r.order_id
        WHERE o.pre_event_id = $1 AND r.reason = 'organiser'`, [preEvent.id]
    )).rows[0].amount;
    return res.json({
      event: { id: preEvent.id, title: preEvent.title, eventDate: preEvent.event_date },
      feePayer: setup.feePayer,
      bank: setup.bank,
      totals: { ...setup.totals, refundedAmount: paidRefunds },
      money: {
        nextPayout: due,
        nextPayoutDay: payday,
        finished: money?.finished === true,
        paid,
        kept: Math.max(0, earned - paid - due),
        finalPayoutDay: finalPayoutDay(money?.eventDate || preEvent.event_date)
      },
      totalOrders: orders.rows[0]?.total_orders || 0,
      orders: orders.rows.map((row) => {
        const mine = items.filter((item) => item.order_id === row.id);
        const refunded = refunds.filter((entry) => entry.order_id === row.id);
        return {
          reference: row.reference, buyerName: row.buyer_name, buyerEmail: row.buyer_email, paidAt: row.paid_at, total: row.total,
          goesToYou: mine.filter((item) => !item.refunded_at).reduce((sum, item) => sum + item.organiser_share, 0),
          refundedAmount: refunded.reduce((sum, entry) => sum + entry.amount, 0),
          refundSent: refunded.length > 0 && refunded.every((entry) => entry.status === 'sent'),
          tickets: mine.map((item) => ({
            id: item.id, guestName: item.guest_name, tierName: item.tier_name, price: item.price,
            refunded: Boolean(item.refunded_at), checkedIn: item.guest_status === 'checked_in'
          }))
        };
      }),
      refunds: (await pool.query(
        `SELECT r.id, r.amount, r.ticket_count, r.status, r.created_at, r.sent_at, o.reference, o.buyer_name, o.buyer_email
           FROM ticket_refunds r JOIN ticket_orders o ON o.id = r.order_id
          WHERE o.pre_event_id = $1 AND r.reason = 'organiser' ORDER BY r.created_at DESC, r.id DESC LIMIT 200`,
        [preEvent.id]
      )).rows.map((row) => ({
        id: row.id, reference: row.reference, buyerName: row.buyer_name, buyerEmail: row.buyer_email, amount: row.amount, tickets: row.ticket_count,
        askedAt: row.created_at, dueBy: refundDueBy(row.created_at), sentAt: row.sent_at, status: row.status
      })),
      payouts: payouts.rows.map((row) => ({
        id: row.id, sentAt: row.sent_at, amount: row.amount, total: row.total, transferCharge: row.transfer_charge,
        bankName: row.bank_name, accountEnding: row.account_number.slice(-4)
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load your ticket sales.');
  }
};

// DELETE /api/tickets/bank/change  -> the organiser takes back a change that is still waiting.
exports.cancelBankChange = async (req, res) => {
  try {
    await requireReady();
    await pool.query(
      "UPDATE ticket_bank_changes SET status = 'cancelled', decided_at = NOW() WHERE church_id = $1 AND status = 'waiting'",
      [req.churchId]
    );
    return res.json({ bank: await loadBank(req.churchId) });
  } catch (error) {
    return sendError(res, error, 'Could not cancel this change. Please try again.');
  }
};

// ---------- Refunds ----------

// Paid tickets that can still be refunded: not refunded already, and not checked in.
const loadRefundable = async (queryable, preEventId, { lock = false } = {}) => (await queryable.query(
  `SELECT i.id, i.order_id, i.guest_name, i.tier_name, i.price, i.rsvp_id, o.reference, o.buyer_name, o.buyer_email, o.event_title
     FROM ticket_items i JOIN ticket_orders o ON o.id = i.order_id LEFT JOIN pre_event_rsvps per ON per.id = i.rsvp_id
    WHERE o.pre_event_id = $1 AND o.status = 'paid' AND i.price > 0 AND i.refunded_at IS NULL
      AND COALESCE(per.status, '') <> 'checked_in'
    ORDER BY LOWER(i.guest_name), i.id${lock ? ' FOR UPDATE OF i' : ''}`,
  [preEventId]
)).rows;

// What Ingather still holds for an event. Refunds can only come out of this.
const loadHeld = async (queryable, preEventId) => {
  const [money] = await loadEventMoney(queryable, { salesBefore: new Date(Date.now() + 60000), preEventId });
  return { held: Math.max(0, (money?.earned || 0) - (money?.paid || 0)), paid: money?.paid || 0 };
};

// GET /api/tickets/events/:id/refunds
exports.getRefunds = async (req, res) => {
  try {
    await requireReady();
    const preEvent = await loadOwnedEvent(pool, req.churchId, req.params.id);
    const tickets = await loadRefundable(pool, preEvent.id);
    const checkedIn = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM ticket_items i JOIN ticket_orders o ON o.id = i.order_id JOIN pre_event_rsvps per ON per.id = i.rsvp_id
        WHERE o.pre_event_id = $1 AND o.status = 'paid' AND i.price > 0 AND i.refunded_at IS NULL AND per.status = 'checked_in'`,
      [preEvent.id]
    )).rows[0].n;
    return res.json({
      ...(await loadHeld(pool, preEvent.id)),
      checkedIn,
      tickets: tickets.map((row) => ({
        id: row.id, guestName: row.guest_name, tierName: row.tier_name, price: row.price,
        buyerName: row.buyer_name, buyerEmail: row.buyer_email, reference: row.reference
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not load the attendees.');
  }
};

// POST /api/tickets/events/:id/refunds
//   { everyone: true } or { ticketIds: [...] }, with confirm: 'REFUND' and amount (the total they agreed to).
// The QR tickets stop working straight away. Ingather then sends the money, within about 7 days.
exports.refundTickets = async (req, res) => {
  try {
    await requireReady();
    const everyone = req.body?.everyone === true;
    const ids = new Set((Array.isArray(req.body?.ticketIds) ? req.body.ticketIds : []).map(Number).filter(Number.isInteger));
    if (!everyone && ids.size === 0) throw ticketError(400, 'Choose who to refund.');
    if (String(req.body?.confirm || '').trim().toUpperCase() !== 'REFUND') throw ticketError(400, 'Type REFUND to confirm.');
    const done = await inTransaction(async (client) => {
      const preEvent = await loadOwnedEvent(client, req.churchId, req.params.id, { lock: true });
      const refundable = await loadRefundable(client, preEvent.id, { lock: true });
      const items = everyone ? refundable : refundable.filter((item) => ids.has(item.id));
      const amount = items.reduce((sum, item) => sum + item.price, 0);
      if (items.length === 0 || (!everyone && items.length !== ids.size) || amount !== Number(req.body?.amount)) {
        throw ticketError(409, 'The attendee list has changed since you opened it. Check it again before you refund.', 'CHANGED');
      }
      const { held, paid } = await loadHeld(client, preEvent.id);
      if (amount > held) {
        throw ticketError(409, `These refunds come to ${naira(amount)}, but we only hold ${naira(held)} for this event because ${naira(paid)} has already been paid to you. Message us from Help and we'll sort it out with you.`, 'NOT_ENOUGH_HELD');
      }
      const orders = new Map();
      items.forEach((item) => {
        if (!orders.has(item.order_id)) orders.set(item.order_id, { ...item, amount: 0, count: 0 });
        const order = orders.get(item.order_id);
        order.amount += item.price;
        order.count += 1;
      });
      const list = [...orders.entries()];
      await client.query(
        `INSERT INTO ticket_refunds (order_id, reason, amount, ticket_count)
         SELECT id, 'organiser', amount, n FROM UNNEST($1::int[], $2::int[], $3::int[]) AS t(id, amount, n)`,
        [list.map(([id]) => id), list.map(([, order]) => order.amount), list.map(([, order]) => order.count)]
      );
      await client.query('UPDATE ticket_items SET refunded_at = NOW() WHERE id = ANY($1::int[])', [items.map((item) => item.id)]);
      // Removing the guest is what makes the QR stop working at the door.
      await client.query('DELETE FROM pre_event_rsvps WHERE id = ANY($1::int[]) AND pre_event_id = $2', [items.map((item) => item.rsvp_id).filter(Boolean), preEvent.id]);
      // Refunding everyone means the event is off: stop new sales, or the tickets would go back on sale.
      if (everyone) await client.query('UPDATE pre_events SET is_rsvp_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [preEvent.id]);
      return { amount, count: items.length, orders: list.map(([, order]) => order) };
    });

    // One email for each buyer's order, a few at a time.
    const dueBy = refundDueBy(new Date());
    (async () => {
      const queue = [...done.orders];
      const worker = async () => {
        for (let order = queue.shift(); order; order = queue.shift()) {
          try {
            await sendTicketRefundEmail({
              email: order.buyer_email, buyerName: order.buyer_name, eventTitle: order.event_title,
              amount: order.amount, tickets: order.count, reference: order.reference, dueBy, kind: 'approved'
            });
          } catch (error) { console.error('Refund email failed:', error.message || error); }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    })();
    return res.json({ amount: done.amount, tickets: done.count, buyers: done.orders.length, dueBy, salesPaused: everyone });
  } catch (error) {
    return sendError(res, error, 'Could not refund these attendees. Please try again.');
  }
};

exports._internals = { confirmOrder, issueTickets, deliverOrder, runTicketChecks, saveSettings, TICKET_REF_PATTERN };
