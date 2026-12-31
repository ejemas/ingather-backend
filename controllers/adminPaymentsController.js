// Admin Payments (Jan 2027), owners only: who paid for a plan, checking a payment with Nomba again, and
// giving a plan for free. A payment is never marked as paid by hand: only Nomba's answer switches it on.
const pool = require('../config/database');
const nomba = require('../utils/nomba');
const { logAdminActivity } = require('../utils/adminActivity');
const { checkFreshCode, CODE_ERROR } = require('../utils/adminStepUp');
const { PLAN_LABELS, EVENT_PLAN_LIMITS, MONTHLY_GUEST_LIMIT, planError } = require('../utils/billingPlans');
const { sendPlanGiftEmail } = require('../utils/emailService');
const { lagosTime, sendCsv } = require('../utils/adminCsv');
const { displayName } = require('./adminOrgsController');
const billing = require('./billingController')._internals;

const PAGE_SIZE = 25;
const EXPORT_LIMIT = 10000;
const TABS = ['all', 'paid', 'waiting', 'failed', 'free'];
const RANGES = { '30d': 30, '90d': 90, all: null };
const WAITING_HOURS = 48; // Ingather keeps asking Nomba about a payment for this long
const GIFT_PLANS = ['single', 'large', 'recurring', 'hq_monthly'];
const MAX_GIFT_MONTHS = 12;

const naira = (value) => `\u20A6${Number(value || 0).toLocaleString('en-NG')}`;
const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const likeText = (value) => `%${value.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

const sendError = (res, error, fallback) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, code: error.code, field: error.field });
  if (error?.isNombaError) return res.status(502).json({ error: 'Nomba did not answer. Wait a minute and check again.', code: 'NOMBA_UNAVAILABLE' });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
};

// Payments and free plans in one list. A free plan is one the team gave that no payment has replaced since.
const BASE = `
  WITH rows AS (
    SELECT 'p' || bp.id AS id, bp.church_id, bp.plan, bp.amount::numeric AS amount,
           CASE WHEN bp.status = 'paid' THEN 'paid'
                WHEN bp.status = 'pending' AND bp.created_at > NOW() - INTERVAL '${WAITING_HOURS} hours' THEN 'waiting'
                ELSE 'failed' END AS state,
           bp.status AS raw_status, COALESCE(bp.paid_at, bp.created_at) AS at, bp.created_at, bp.paid_at, bp.last_checked_at,
           bp.reference, bp.nomba_order_reference, bp.nomba_transaction_id, bp.period_end,
           jsonb_array_length(bp.items) AS cities, pe.title AS event_title, NULL::text AS note
      FROM billing_payments bp LEFT JOIN pre_events pe ON pe.id = bp.pre_event_id
    UNION ALL
    SELECT 'e' || b.id, b.church_id, b.plan, 0, 'free', 'free', b.updated_at, b.updated_at, NULL, NULL, NULL, NULL, NULL, NULL, 0, pe.title, b.note
      FROM billing_event_plans b JOIN pre_events pe ON pe.id = b.pre_event_id
     WHERE b.source = 'admin' AND b.payment_id IS NULL
    UNION ALL
    SELECT 'a' || b.id, b.church_id, b.plan, 0, 'free', 'free', b.created_at, b.created_at, NULL, NULL, NULL, NULL, NULL, b.ends_at, 0, NULL, b.note
      FROM billing_account_plans b WHERE b.source = 'admin' AND b.payment_id IS NULL
  ),
  list AS (SELECT rows.*, c.church_name, c.branch_name, c.email FROM rows JOIN churches c ON c.id = rows.church_id)`;

const mapRow = (row) => ({
  id: row.id,
  churchId: row.church_id,
  organiser: displayName(row),
  email: row.email,
  plan: row.plan,
  planLabel: PLAN_LABELS[row.plan] || row.plan,
  amount: Number(row.amount),
  state: row.state,
  at: row.at,
  createdAt: row.created_at,
  paidAt: row.paid_at,
  lastCheckedAt: row.last_checked_at,
  reference: row.reference,
  nombaOrder: row.nomba_order_reference,
  nombaTransaction: row.nomba_transaction_id,
  periodEnd: row.period_end,
  cities: Number(row.cities) || 0,
  eventTitle: row.event_title,
  note: row.note
});

const filters = (query) => {
  const params = [];
  const where = [];
  const days = Object.prototype.hasOwnProperty.call(RANGES, query.range) ? RANGES[query.range] : RANGES['30d'];
  if (days) where.push(`at > NOW() - INTERVAL '${days} days'`);
  const search = String(query.q || '').trim().slice(0, 120);
  if (search) {
    params.push(likeText(search));
    where.push(`(church_name ILIKE $1 OR branch_name ILIKE $1 OR email ILIKE $1 OR reference ILIKE $1 OR nomba_transaction_id ILIKE $1 OR event_title ILIKE $1)`);
  }
  return { params, where, tab: TABS.includes(query.tab) ? query.tab : 'all' };
};
const whereSql = (parts) => (parts.length ? `WHERE ${parts.join(' AND ')}` : '');

// GET /api/admin/payments?tab=&range=30d&q=&page=1
const listPayments = async (req, res) => {
  const page = Math.max(1, Math.min(400, parseInt(req.query.page, 10) || 1));
  const { params, where, tab } = filters(req.query);
  const shown = tab === 'all' ? where : [...where, `state = '${tab}'`];
  try {
    const [rows, counts, monthly] = await Promise.all([
      pool.query(`${BASE} SELECT * FROM list ${whereSql(shown)} ORDER BY at DESC, id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params),
      pool.query(`${BASE} SELECT state, COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total FROM list ${whereSql(where)} GROUP BY state`, params),
      pool.query(
        `SELECT m.plan, m.ends_at, c.church_name, c.branch_name FROM (
           SELECT church_id, plan, MAX(ends_at) AS ends_at, BOOL_OR(starts_at <= NOW()) AS started
             FROM billing_account_plans WHERE ends_at > NOW() GROUP BY church_id, plan) m
           JOIN churches c ON c.id = m.church_id WHERE m.started ORDER BY m.ends_at`
      )
    ]);
    const by = Object.fromEntries(counts.rows.map((row) => [row.state, { count: row.n, total: Number(row.total) }]));
    const count = (key) => by[key]?.count || 0;
    const all = counts.rows.reduce((sum, row) => sum + row.n, 0);
    const soon = monthly.rows.filter((row) => new Date(row.ends_at).getTime() < Date.now() + 7 * 86400000);
    return res.json({
      tab,
      page,
      total: tab === 'all' ? all : count(tab),
      counts: { all, paid: count('paid'), waiting: count('waiting'), failed: count('failed'), free: count('free') },
      paidTotal: by.paid?.total || 0,
      waitingTotal: by.waiting?.total || 0,
      monthly: {
        total: monthly.rows.length,
        recurring: monthly.rows.filter((row) => row.plan === 'recurring').length,
        hqMonthly: monthly.rows.filter((row) => row.plan === 'hq_monthly').length,
        endingSoon: soon.length,
        nextEnding: soon[0] ? { organiser: displayName(soon[0]), endsAt: soon[0].ends_at } : null
      },
      payments: rows.rows.map(mapRow)
    });
  } catch (error) {
    return sendError(res, error, 'Could not load payments. Please try again.');
  }
};

const STATE_WORDS = { paid: 'Paid', waiting: 'Waiting', failed: 'Not paid', free: 'Given free' };

// GET /api/admin/payments/export
const exportPayments = async (req, res) => {
  const { params, where, tab } = filters(req.query);
  const shown = tab === 'all' ? where : [...where, `state = '${tab}'`];
  try {
    const rows = (await pool.query(`${BASE} SELECT * FROM list ${whereSql(shown)} ORDER BY at DESC, id DESC LIMIT ${EXPORT_LIMIT}`, params)).rows.map(mapRow);
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Exported payments', detail: `${rows.length} rows (${tab})` });
    return sendCsv(res, `payments-${tab}`,
      ['Organiser', 'Email', 'Plan', 'Event', 'Amount (NGN)', 'Status', 'Date (Nigeria time)', 'Ingather number', 'Nomba number', 'Plan ends', 'Note'],
      rows.map((row) => [row.organiser, row.email, row.planLabel, row.eventTitle || (row.cities ? `${row.cities} cities` : ''), row.amount,
        STATE_WORDS[row.state], lagosTime(row.at), row.reference, row.nombaTransaction, lagosTime(row.periodEnd), row.note]));
  } catch (error) {
    return sendError(res, error, 'Could not export. Please try again.');
  }
};

const paymentId = (value) => (/^p\d+$/.test(String(value)) ? Number(String(value).slice(1)) : 0);

// POST /api/admin/payments/:id/check  -> asks Nomba now. Works on a failed one too: a declined card can be
// tried again on the same Nomba page.
const checkPayment = async (req, res) => {
  let reopened = null;
  try {
    const id = paymentId(req.params.id);
    const payment = (await pool.query('SELECT * FROM billing_payments WHERE id = $1', [id])).rows[0];
    if (!payment) throw planError(404, 'Payment not found.');
    if (payment.status !== 'paid') {
      if (!nomba.isConfigured()) throw planError(503, 'Payments with Nomba are not set up on this server.');
      if (payment.status === 'failed') {
        const opened = await pool.query("UPDATE billing_payments SET status = 'pending' WHERE id = $1 AND status = 'failed' RETURNING id", [id]);
        if (opened.rows[0]) reopened = id;
      }
      await billing.confirmPayment(payment.reference);
      reopened = null;
    }
    const row = (await pool.query(`${BASE} SELECT * FROM list WHERE id = $1`, [`p${id}`])).rows[0];
    const result = mapRow(row);
    if (payment.status !== 'paid') {
      await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Checked a payment with Nomba', detail: `${result.organiser}, ${payment.reference}: ${result.state === 'paid' ? 'paid, plan switched on' : 'not paid'}` });
    }
    return res.json({ payment: result });
  } catch (error) {
    if (reopened) await pool.query("UPDATE billing_payments SET status = 'failed' WHERE id = $1 AND status = 'pending'", [reopened]).catch(() => {});
    return sendError(res, error, 'Could not check this payment. Please try again.');
  }
};

// GET /api/admin/plan-organisers?q=  or ?id=  -> organisers to pick from, with their coming events
const findOrganisers = async (req, res) => {
  try {
    const search = String(req.query.q || '').trim().slice(0, 120);
    const id = Number(req.query.id) || 0;
    if (!id && search.length < 2) return res.json({ organisers: [] });
    const found = await pool.query(
      `SELECT c.id, c.church_name, c.branch_name, c.email, c.parent_church_id,
              (SELECT COUNT(*) FROM churches k WHERE k.parent_church_id = c.id)::int AS cities,
              (SELECT COALESCE(json_agg(json_build_object('id', pe.id, 'title', pe.title, 'date', pe.event_date, 'plan', b.plan, 'limit', b.guest_limit) ORDER BY pe.event_date), '[]'::json)
                 FROM pre_events pe LEFT JOIN billing_event_plans b ON b.pre_event_id = pe.id
                WHERE pe.church_id = c.id AND pe.event_date >= NOW() - INTERVAL '12 hours') AS events
         FROM churches c
        WHERE CASE WHEN $1::int > 0 THEN c.id = $1::int
                   ELSE c.church_name ILIKE $2 OR c.branch_name ILIKE $2 OR c.email ILIKE $2 END
        ORDER BY LOWER(c.church_name), c.id LIMIT 8`,
      [id, likeText(search)]
    );
    return res.json({
      organisers: found.rows.map((row) => ({
        id: row.id, name: displayName(row), email: row.email, isCity: Boolean(row.parent_church_id), cities: row.cities,
        events: row.events.map((event) => ({ ...event, planLabel: event.plan ? PLAN_LABELS[event.plan] : null }))
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not search organisers. Please try again.');
  }
};

// POST /api/admin/plans/give { churchId, plan, preEventId?, months?, note, code }
const givePlan = async (req, res) => {
  const client = await pool.connect();
  let open = false;
  try {
    const plan = String(req.body?.plan || '');
    const churchId = Number(req.body?.churchId);
    const note = clip(req.body?.note, 200);
    const months = req.body?.months === undefined ? 1 : Number(req.body.months);
    if (!Number.isInteger(churchId) || churchId < 1) throw Object.assign(planError(400, 'Choose an organiser.'), { field: 'organiser' });
    if (!GIFT_PLANS.includes(plan)) throw Object.assign(planError(400, 'Choose a plan.'), { field: 'plan' });
    if (!note) throw Object.assign(planError(400, 'Write why you are giving it.'), { field: 'note' });
    const forEvent = plan === 'single' || plan === 'large';
    if (!forEvent && (!Number.isInteger(months) || months < 1 || months > MAX_GIFT_MONTHS)) throw planError(400, `Choose 1 to ${MAX_GIFT_MONTHS} months.`);
    const church = (await pool.query('SELECT id, church_name, branch_name, email, parent_church_id FROM churches WHERE id = $1', [churchId])).rows[0];
    if (!church) throw planError(404, 'Organiser not found.');
    const event = forEvent
      ? (await pool.query('SELECT id, title FROM pre_events WHERE id = $1 AND church_id = $2', [Number(req.body?.preEventId) || 0, churchId])).rows[0]
      : null;
    if (forEvent && !event) throw Object.assign(planError(400, 'Choose which event it is for.'), { field: 'event' });
    if (!forEvent && church.parent_church_id) throw planError(400, 'This is a city page. Give the monthly plan to its HQ.');
    if (plan === 'hq_monthly') {
      const cities = (await pool.query('SELECT COUNT(*)::int AS n FROM churches WHERE parent_church_id = $1', [churchId])).rows[0].n;
      if (!cities) throw planError(400, 'This organiser has no cities. Give them Recurring instead.');
    }
    const name = displayName(church);
    const what = forEvent ? `${PLAN_LABELS[plan]} for ${event.title}` : `${PLAN_LABELS[plan]}, ${months} ${months === 1 ? 'month' : 'months'}`;
    if (!(await checkFreshCode({ req, code: req.body?.code, action: `Giving ${name} a free plan` }))) return res.status(401).json(CODE_ERROR);

    await client.query('BEGIN');
    open = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext('give-plan'), $1)", [churchId]);
    let endsAt = null;
    if (forEvent) {
      const saved = await client.query(
        `INSERT INTO billing_event_plans (pre_event_id, church_id, plan, guest_limit, source, payment_id, note)
         VALUES ($1, $2, $3, $4, 'admin', NULL, $5)
         ON CONFLICT (pre_event_id) DO UPDATE
           SET plan = EXCLUDED.plan, guest_limit = EXCLUDED.guest_limit, source = 'admin', payment_id = NULL, note = EXCLUDED.note, updated_at = NOW()
           WHERE billing_event_plans.guest_limit < EXCLUDED.guest_limit
         RETURNING id`,
        [event.id, churchId, plan, EVENT_PLAN_LIMITS[plan], note]
      );
      if (!saved.rows[0]) throw planError(409, 'This event already has this plan or a bigger one.');
    } else {
      const latest = (await client.query(
        'SELECT MAX(ends_at) AS ends_at FROM billing_account_plans WHERE church_id = $1 AND plan = $2 AND ends_at > NOW()', [churchId, plan]
      )).rows[0].ends_at;
      endsAt = (await client.query(
        `INSERT INTO billing_account_plans (church_id, plan, starts_at, ends_at, source, note)
         VALUES ($1, $2, COALESCE($3::timestamptz, NOW()), COALESCE($3::timestamptz, NOW()) + make_interval(months => $4), 'admin', $5) RETURNING ends_at`,
        [churchId, plan, latest, months, note]
      )).rows[0].ends_at;
    }
    await client.query('COMMIT');
    open = false;
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Gave a plan for free', detail: `${name}: ${what}. ${note}` });
    sendPlanGiftEmail({
      email: church.email, organizerName: church.church_name, planLabel: PLAN_LABELS[plan], eventTitle: event?.title || null,
      guests: forEvent ? EVENT_PLAN_LIMITS[plan] : MONTHLY_GUEST_LIMIT, endsAt, eventId: event?.id || null
    }).catch((error) => console.error('Free plan email failed:', error.message || error));
    return res.status(201).json({ organiser: name, what, endsAt });
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    return sendError(res, error, 'Could not give this plan. Nothing changed. Please try again.');
  } finally {
    client.release();
  }
};

module.exports = { listPayments, exportPayments, checkPayment, findOrganisers, givePlan, naira, likeText };
