// Plans and payments (Dec 2026). Organisers pay for a plan on Nomba's page; a plan only switches on
// after Ingather has asked Nomba directly and Nomba confirmed the payment for the full amount.
// Prices come from utils/billingPlans.js, never from the browser.
const crypto = require('crypto');
const pool = require('../config/database');
const nomba = require('../utils/nomba');
const { sendPaymentReceiptEmail } = require('../utils/emailService');
const {
  PLAN_PRICES, EVENT_PLAN_LIMITS, HQ_CITY_SIZES, PLAN_LABELS, MONTHLY_GUEST_LIMIT, FREE_GUEST_LIMIT,
  planError, activeMonthlyPlan, countGuests, getGuestAllowance, priceFor
} = require('../utils/billingPlans');

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const REF_PATTERN = /ING-[23456789A-HJKMNP-Z]{12}/;
const CHECK_COOLDOWN_MS = 5000;

const newReference = () => {
  const bytes = crypto.randomBytes(12);
  let out = 'ING-';
  for (let i = 0; i < 12; i += 1) out += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
  return out;
};

const sendError = (res, error, fallback) => {
  if (error && error.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code });
  if (error && error.isNombaError) {
    console.error('Nomba error:', error.message, error.details || '');
    return res.status(502).json({ error: error.message, code: 'NOMBA_UNAVAILABLE' });
  }
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

// HQ managing a city (city pass) can't buy plans: plans are bought from the HQ's own sign-in.
const refuseCityPass = (req) => {
  if (req.hqChurchId !== undefined) throw planError(403, 'Open Plans from your HQ account to manage payments.', 'CITY_PASS');
};

const loadAccount = async (churchId) => {
  const result = await pool.query(
    'SELECT id, church_name, email, parent_church_id FROM churches WHERE id = $1',
    [churchId]
  );
  const account = result.rows[0];
  if (!account) throw planError(404, 'Your account could not be found.');
  const cities = await pool.query(
    `SELECT id, COALESCE(NULLIF(TRIM(city_name), ''), church_name) AS city_name
       FROM churches WHERE parent_church_id = $1 ORDER BY LOWER(COALESCE(NULLIF(TRIM(city_name), ''), church_name)), id`,
    [churchId]
  );
  return { ...account, cities: cities.rows };
};

const mapPayment = (row) => ({
  reference: row.reference,
  plan: row.plan,
  planLabel: PLAN_LABELS[row.plan] || row.plan,
  amount: Number(row.amount),
  status: row.status === 'pending' && Date.now() - new Date(row.created_at).getTime() > 3600 * 1000
    ? 'abandoned'
    : row.status,
  preEventId: row.pre_event_id,
  preEventTitle: row.pre_event_title || null,
  items: row.items || [],
  periodStart: row.period_start,
  periodEnd: row.period_end,
  createdAt: row.created_at,
  paidAt: row.paid_at
});

// ---------- What the organiser has ----------

// GET /api/billing/summary
exports.getSummary = async (req, res) => {
  try {
    refuseCityPass(req);
    const account = await loadAccount(req.churchId);
    const isCity = Boolean(account.parent_church_id);
    await reconcilePending({ churchId: account.id, limit: 5, minGapSeconds: 15 });
    const recurringEnds = await activeMonthlyPlan(pool, account.id, 'recurring');
    const hqMonthlyEnds = await activeMonthlyPlan(pool, isCity ? account.parent_church_id : account.id, 'hq_monthly');
    const payments = await pool.query(
      `SELECT bp.*, pe.title AS pre_event_title
         FROM billing_payments bp
         LEFT JOIN pre_events pe ON pe.id = bp.pre_event_id
        WHERE bp.church_id = $1 AND bp.status IN ('paid', 'failed')
        ORDER BY COALESCE(bp.paid_at, bp.created_at) DESC
        LIMIT 100`,
      [account.id]
    );
    return res.json({
      paymentsReady: nomba.isConfigured(),
      isCity,
      isHq: account.cities.length > 0,
      cityCount: account.cities.length,
      prices: PLAN_PRICES,
      limits: { free: FREE_GUEST_LIMIT, single: EVENT_PLAN_LIMITS.single, large: EVENT_PLAN_LIMITS.large, monthly: MONTHLY_GUEST_LIMIT },
      recurring: recurringEnds ? { active: true, endsAt: recurringEnds } : { active: false },
      hqMonthly: hqMonthlyEnds ? { active: true, endsAt: hqMonthlyEnds } : { active: false },
      payments: payments.rows.map(mapPayment)
    });
  } catch (error) {
    return sendError(res, error, 'Could not load your plan. Please try again.');
  }
};

// GET /api/billing/events/:id  -> the guest limit for one of the organiser's RSVP pages.
exports.getEventAllowance = async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM pre_events WHERE id = $1 AND church_id = $2', [req.params.id, req.churchId]);
    const preEvent = result.rows[0];
    if (!preEvent) throw planError(404, 'RSVP page not found.');
    const allowance = await getGuestAllowance(pool, preEvent);
    const used = await countGuests(pool, preEvent.id);
    return res.json({
      preEventId: preEvent.id,
      plan: allowance.plan,
      planLabel: allowance.label,
      limit: allowance.limit,
      used,
      reason: allowance.reason,
      freeEventId: allowance.freeEventId || null,
      canUpgrade: req.hqChurchId === undefined,
      upgrades: allowance.reason === 'hq_billed' ? [] : ['single', 'large'].filter(plan => EVENT_PLAN_LIMITS[plan] > allowance.limit)
    });
  } catch (error) {
    return sendError(res, error, 'Could not load this event\'s plan.');
  }
};

// GET /api/billing/hq-pages  -> each city with its upcoming RSVP pages and their current limits (HQ only).
exports.getHqPages = async (req, res) => {
  try {
    refuseCityPass(req);
    const account = await loadAccount(req.churchId);
    if (account.cities.length === 0) return res.json({ cities: [] });
    const pages = await pool.query(
      `SELECT id, church_id, title, event_date, created_at FROM pre_events
        WHERE church_id = ANY($1::int[]) AND event_date >= NOW() - INTERVAL '12 hours'
        ORDER BY event_date ASC, id ASC`,
      [account.cities.map(city => city.id)]
    );
    const byCity = new Map(account.cities.map(city => [city.id, { cityId: city.id, cityName: city.city_name, pages: [] }]));
    for (const page of pages.rows) {
      const allowance = await getGuestAllowance(pool, page);
      byCity.get(page.church_id)?.pages.push({
        id: page.id, title: page.title, eventDate: page.event_date,
        limit: allowance.limit, plan: allowance.plan, planLabel: allowance.label
      });
    }
    return res.json({ cities: [...byCity.values()] });
  } catch (error) {
    return sendError(res, error, 'Could not load your cities\' RSVP pages.');
  }
};

// ---------- Paying ----------

// Nomba sends the organiser back to the Ingather site they paid from (live site, or a local copy
// while testing), but only if it's one of Ingather's own addresses.
const frontendBase = () => String(process.env.FRONTEND_URL || 'https://www.ingather.app').replace(/\/+$/, '');
const knownSites = () => [
  frontendBase(),
  ...String(process.env.CORS_ORIGINS || process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()),
  'https://www.ingather.app', 'https://ingather.app', 'http://localhost:3000', 'http://127.0.0.1:3000'
].filter(Boolean).map(o => o.replace(/\/+$/, ''));
const siteFor = (req) => {
  const origin = String(req.get?.('origin') || '').replace(/\/+$/, '');
  return origin && knownSites().includes(origin) ? origin : frontendBase();
};
const callbackUrlFor = (req, reference) => `${siteFor(req)}/billing/return?ref=${encodeURIComponent(reference)}`;

// Works out exactly what is being bought, from the server's own data. Returns the payment row values.
const buildPurchase = async (account, body) => {
  const plan = String(body?.plan || '');
  const isCity = Boolean(account.parent_church_id);

  if (plan === 'single' || plan === 'large') {
    if (isCity) throw planError(403, 'Your HQ activates plans for this city.', 'HQ_BILLED');
    const preEventId = Number(body.preEventId);
    if (!Number.isInteger(preEventId)) throw planError(400, 'Choose the event to upgrade.');
    const owned = await pool.query('SELECT * FROM pre_events WHERE id = $1 AND church_id = $2', [preEventId, account.id]);
    if (!owned.rows[0]) throw planError(404, 'RSVP page not found.');
    const allowance = await getGuestAllowance(pool, owned.rows[0]);
    if (allowance.limit >= EVENT_PLAN_LIMITS[plan]) {
      throw planError(409, `This event already allows ${allowance.limit.toLocaleString()} guests.`, 'ALREADY_COVERED');
    }
    return { plan, amount: priceFor({ plan }), preEventId, items: [] };
  }

  if (plan === 'recurring') {
    if (isCity) throw planError(403, 'Your HQ activates plans for this city.', 'HQ_BILLED');
    return { plan, amount: priceFor({ plan }), preEventId: null, items: [] };
  }

  if (plan === 'hq_monthly') {
    if (account.cities.length === 0) throw planError(400, 'HQ Monthly is for accounts with cities. Add a city first.');
    return { plan, amount: priceFor({ plan, cityCount: account.cities.length }), preEventId: null, items: [{ cityCount: account.cities.length }] };
  }

  if (plan === 'hq_event') {
    if (account.cities.length === 0) throw planError(400, 'HQ Event is for accounts with cities. Add a city first.');
    const raw = Array.isArray(body.items) ? body.items : [];
    if (raw.length === 0) throw planError(400, 'Choose at least one city event.');
    if (raw.length > 100) throw planError(400, 'Too many cities in one payment.');
    const cityIds = new Set(account.cities.map(city => city.id));
    const seenCities = new Set();
    const items = [];
    for (const entry of raw) {
      const preEventId = Number(entry?.preEventId);
      const size = entry?.size === 'large' ? 'large' : 'standard';
      if (!Number.isInteger(preEventId)) throw planError(400, 'Choose an RSVP page for each city.');
      const found = await pool.query('SELECT id, church_id, title FROM pre_events WHERE id = $1', [preEventId]);
      const page = found.rows[0];
      if (!page || !cityIds.has(page.church_id)) throw planError(404, 'One of those RSVP pages is not in your cities.');
      if (seenCities.has(page.church_id)) throw planError(400, 'Choose one RSVP page per city.');
      seenCities.add(page.church_id);
      items.push({ cityId: page.church_id, preEventId, size, title: page.title });
    }
    return { plan, amount: priceFor({ plan, items }), preEventId: null, items };
  }

  throw planError(400, 'Choose a valid plan.', 'BAD_PLAN');
};

// POST /api/billing/checkout  { plan, preEventId?, items? }  -> { reference, checkoutLink, amount }
exports.startCheckout = async (req, res) => {
  try {
    refuseCityPass(req);
    if (!nomba.isConfigured()) throw planError(503, 'Payments are not available yet. Please try again later.', 'PAYMENTS_OFF');
    const account = await loadAccount(req.churchId);
    const purchase = await buildPurchase(account, req.body);
    const reference = newReference();

    const inserted = await pool.query(
      `INSERT INTO billing_payments (church_id, plan, amount, reference, pre_event_id, items)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
      [account.id, purchase.plan, purchase.amount, reference, purchase.preEventId, JSON.stringify(purchase.items)]
    );
    const order = await nomba.createCheckoutOrder({
      reference,
      amount: purchase.amount,
      customerEmail: account.email,
      customerId: account.id,
      callbackUrl: callbackUrlFor(req, reference)
    });
    await pool.query(
      'UPDATE billing_payments SET checkout_link = $1, nomba_order_reference = $2 WHERE id = $3',
      [order.checkoutLink, order.nombaOrderReference, inserted.rows[0].id]
    );
    return res.status(201).json({ reference, checkoutLink: order.checkoutLink, amount: purchase.amount, plan: purchase.plan });
  } catch (error) {
    return sendError(res, error, 'Could not start the payment. Please try again.');
  }
};

// ---------- Confirming ----------

// Switches on what was bought. Runs inside the caller's transaction, once per payment.
const applyPlan = async (client, payment) => {
  if (payment.plan === 'single' || payment.plan === 'large') {
    if (!payment.pre_event_id) return;
    await client.query(
      `INSERT INTO billing_event_plans (pre_event_id, church_id, plan, guest_limit, payment_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (pre_event_id) DO UPDATE
         SET plan = EXCLUDED.plan, guest_limit = EXCLUDED.guest_limit, payment_id = EXCLUDED.payment_id, updated_at = NOW()
         WHERE billing_event_plans.guest_limit < EXCLUDED.guest_limit`,
      [payment.pre_event_id, payment.church_id, payment.plan, EVENT_PLAN_LIMITS[payment.plan], payment.id]
    );
    return;
  }
  if (payment.plan === 'hq_event') {
    for (const item of payment.items || []) {
      const page = await client.query('SELECT church_id FROM pre_events WHERE id = $1', [item.preEventId]);
      if (!page.rows[0]) continue;
      await client.query(
        `INSERT INTO billing_event_plans (pre_event_id, church_id, plan, guest_limit, payment_id)
         VALUES ($1, $2, 'hq_event', $3, $4)
         ON CONFLICT (pre_event_id) DO UPDATE
           SET plan = 'hq_event', guest_limit = EXCLUDED.guest_limit, payment_id = EXCLUDED.payment_id, updated_at = NOW()
           WHERE billing_event_plans.guest_limit < EXCLUDED.guest_limit`,
        [item.preEventId, page.rows[0].church_id, HQ_CITY_SIZES[item.size] || HQ_CITY_SIZES.standard, payment.id]
      );
    }
    return;
  }
  // Monthly: a renewal starts when the current month ends, so paying early never loses days.
  const latest = await client.query(
    'SELECT MAX(ends_at) AS ends_at FROM billing_account_plans WHERE church_id = $1 AND plan = $2 AND ends_at > NOW()',
    [payment.church_id, payment.plan]
  );
  const period = await client.query(
    `SELECT GREATEST(NOW(), COALESCE($1::timestamptz, NOW())) AS starts_at,
            GREATEST(NOW(), COALESCE($1::timestamptz, NOW())) + INTERVAL '1 month' AS ends_at`,
    [latest.rows[0]?.ends_at || null]
  );
  const { starts_at: startsAt, ends_at: endsAt } = period.rows[0];
  await client.query(
    `INSERT INTO billing_account_plans (church_id, plan, starts_at, ends_at, payment_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [payment.church_id, payment.plan, startsAt, endsAt, payment.id]
  );
  await client.query('UPDATE billing_payments SET period_start = $1, period_end = $2 WHERE id = $3', [startsAt, endsAt, payment.id]);
};

// Ingather's own receipt email. Never blocks or undoes a confirmed payment.
const sendReceipt = async (payment) => {
  const info = await pool.query(
    `SELECT c.email, c.church_name, pe.title
       FROM churches c LEFT JOIN pre_events pe ON pe.id = $2
      WHERE c.id = $1`,
    [payment.church_id, payment.pre_event_id]
  );
  const row = info.rows[0];
  if (!row?.email) return;
  const link = payment.pre_event_id ? `${frontendBase()}/pre-events/${payment.pre_event_id}` : `${frontendBase()}/billing`;
  const cities = payment.plan === 'hq_event' ? (payment.items || []).length : 0;
  await sendPaymentReceiptEmail({
    email: row.email,
    organizerName: row.church_name,
    planLabel: PLAN_LABELS[payment.plan] || payment.plan,
    eventTitle: row.title || (cities ? `${cities} ${cities === 1 ? 'city' : 'cities'}` : null),
    amount: payment.amount,
    reference: payment.reference,
    paidAt: payment.paid_at,
    periodEnd: payment.period_end,
    dashboardLink: link
  });
};

// Asks Nomba about a pending payment and, if Nomba confirms it in full, switches the plan on.
// Safe to call many times and from several places at once: only the first confirmation counts.
const confirmPayment = async (reference) => {
  const found = await pool.query('SELECT * FROM billing_payments WHERE reference = $1', [reference]);
  const payment = found.rows[0];
  if (!payment) return null;
  if (payment.status !== 'pending') return payment;

  const check = await nomba.verifyByReference(reference);
  await pool.query('UPDATE billing_payments SET last_checked_at = NOW() WHERE id = $1', [payment.id]);
  if (check.found && check.failed) {
    const failed = await pool.query(
      "UPDATE billing_payments SET status = 'failed' WHERE id = $1 AND status = 'pending' RETURNING *",
      [payment.id]
    );
    return failed.rows[0] || payment;
  }
  const paidInFull = check.success
    && (!check.orderReference || check.orderReference === reference)
    && check.amount !== null && check.amount + 0.005 >= Number(payment.amount);
  if (!paidInFull) {
    if (check.success) console.error(`Payment ${reference}: Nomba reports success but amount ${check.amount} < ${payment.amount}.`);
    return payment;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query('SELECT * FROM billing_payments WHERE id = $1 FOR UPDATE', [payment.id]);
    const row = locked.rows[0];
    if (row.status !== 'pending') {
      await client.query('ROLLBACK');
      return row;
    }
    const updated = await client.query(
      `UPDATE billing_payments
          SET status = 'paid', paid_at = NOW(), paid_amount = $2, nomba_transaction_id = $3
        WHERE id = $1 RETURNING *`,
      [row.id, check.amount, check.transactionId]
    );
    await applyPlan(client, updated.rows[0]);
    await client.query('COMMIT');
    const done = await pool.query('SELECT * FROM billing_payments WHERE id = $1', [row.id]);
    sendReceipt(done.rows[0]).catch((error) => console.error('Payment receipt error:', error.message || error));
    return done.rows[0];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

// Re-checks unconfirmed payments with Nomba, so a payment is confirmed even if the organiser never
// comes back to the confirmation page (closed tab, slow transfer). Newer payments are checked more often.
const reconcilePending = async ({ churchId = null, limit = 20, minGapSeconds = null } = {}) => {
  if (!nomba.isConfigured()) return 0;
  const gapSql = minGapSeconds !== null
    ? `last_checked_at < NOW() - INTERVAL '${Number(minGapSeconds)} seconds'`
    : `last_checked_at < NOW() - CASE
         WHEN created_at > NOW() - INTERVAL '1 hour' THEN INTERVAL '1 minute'
         WHEN created_at > NOW() - INTERVAL '24 hours' THEN INTERVAL '10 minutes'
         ELSE INTERVAL '1 hour' END`;
  const params = [limit];
  if (churchId) params.push(churchId);
  const due = await pool.query(
    `SELECT reference FROM billing_payments
      WHERE status = 'pending'
        AND created_at > NOW() - INTERVAL '48 hours'
        AND (last_checked_at IS NULL OR ${gapSql})
        ${churchId ? 'AND church_id = $2' : ''}
      ORDER BY created_at DESC
      LIMIT $1`,
    params
  );
  let confirmed = 0;
  for (const { reference } of due.rows) {
    try {
      const result = await confirmPayment(reference);
      if (result?.status === 'paid') confirmed += 1;
    } catch (error) {
      console.error(`Payment check ${reference} failed:`, error.message || error);
    }
  }
  return confirmed;
};

let reconcileTimer = null;
const startPaymentReconciler = () => {
  if (reconcileTimer || process.env.NODE_ENV === 'test') return;
  reconcileTimer = setInterval(() => {
    reconcilePending().catch((error) => {
      if (error?.code !== '42P01') console.error('Payment reconciler error:', error.message || error);
    });
  }, 60 * 1000);
  if (reconcileTimer.unref) reconcileTimer.unref();
};
exports.startPaymentReconciler = startPaymentReconciler;

// GET /api/billing/payments/:reference  -> the payment's status (checks with Nomba if still pending).
exports.getPayment = async (req, res) => {
  try {
    refuseCityPass(req);
    const reference = String(req.params.reference || '');
    if (!REF_PATTERN.test(reference)) throw planError(404, 'Payment not found.');
    const found = await pool.query('SELECT * FROM billing_payments WHERE reference = $1 AND church_id = $2', [reference, req.churchId]);
    let payment = found.rows[0];
    if (!payment) throw planError(404, 'Payment not found.');
    const recentlyChecked = payment.last_checked_at && Date.now() - new Date(payment.last_checked_at).getTime() < CHECK_COOLDOWN_MS;
    if (payment.status === 'pending' && !recentlyChecked) {
      payment = (await confirmPayment(reference)) || payment;
    }
    const withTitle = await pool.query(
      `SELECT bp.*, pe.title AS pre_event_title FROM billing_payments bp
         LEFT JOIN pre_events pe ON pe.id = bp.pre_event_id WHERE bp.id = $1`,
      [payment.id]
    );
    return res.json({ payment: mapPayment(withTitle.rows[0]) });
  } catch (error) {
    return sendError(res, error, 'Could not check this payment. Please try again.');
  }
};

// Finds an Ingather reference anywhere in Nomba's webhook (the field differs by payment method).
const findReference = (value, depth = 0, pattern = REF_PATTERN) => {
  if (depth > 6 || value == null) return null;
  if (typeof value === 'string') {
    const match = value.match(pattern);
    return match ? match[0] : null;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const found = findReference(value[key], depth + 1, pattern);
      if (found) return found;
    }
  }
  return null;
};

// POST /api/billing/nomba/webhook  (no sign-in; Nomba calls this)
// A webhook never switches a plan on by itself: it only prompts Ingather to ask Nomba directly.
exports.nombaWebhook = async (req, res) => {
  const tickets = require('./ticketController')._internals;
  try {
    const payload = req.body || {};
    const signature = nomba.verifyWebhookSignature(payload, req.headers || {});
    if (signature.checked && !signature.valid) {
      console.warn('Nomba webhook with a bad signature ignored.');
      return res.status(401).json({ error: 'Invalid signature.' });
    }
    if (payload.event_type && payload.event_type !== 'payment_success') {
      return res.status(200).json({ received: true });
    }
    const reference = findReference(payload);
    if (reference) await confirmPayment(reference);
    // Ticket orders use the same webhook, with references that start with TKT-.
    const ticketReference = findReference(payload, 0, tickets.TICKET_REF_PATTERN);
    if (ticketReference) await tickets.confirmOrder(ticketReference);
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Nomba webhook error:', error.message || error);
    // 500 lets Nomba retry later; the return page also checks, so nothing is lost.
    return res.status(500).json({ error: 'Could not process the webhook.' });
  }
};

exports._internals = { confirmPayment, applyPlan, findReference, newReference, reconcilePending, siteFor, REF_PATTERN };
