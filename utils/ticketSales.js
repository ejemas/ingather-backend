// Ticket sales (Dec 2026): the money rules and the shared database lookups.
// Every amount is whole Naira and is worked out here, never in the browser.
//
//   Fee per ticket: 5% of the price + ₦100 (no ₦100 on tickets up to ₦2,000). Payment processing is
//   included. Guests pay it on top (default) or the organiser takes it out of the price.
//   Payouts: every Monday, 80% of an event's sales up to Sunday night; the rest on the Monday after
//   the event. Refunds give back the ticket price; the fee is not refunded.
const pool = require('../config/database');

const FEE_PERCENT = 5;
const FEE_FLAT = 100;
const FLAT_FEE_ABOVE = 2000;
const WEEKLY_SHARE = 0.8;
const MAX_PER_ORDER = 10;
const HOLD_MINUTES = 15;
// The buyer sees 15 minutes; seats are really kept a little longer so a payment made at the last
// moment still finds its tickets.
const HOLD_GRACE_MINUTES = 5;
const MIN_PRICE = 100;
const MAX_PRICE = 5000000;
const MAX_QUANTITY = 100000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Nigeria is UTC+1 all year
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Refunds reach the buyer about this many days after the organiser asks for them.
const REFUND_DAYS = 7;
const refundDueBy = (askedAt) => new Date(new Date(askedAt).getTime() + REFUND_DAYS * 86400000);

// A change of bank account can be approved this many working days (Monday to Friday) after it is asked for.
const BANK_CHANGE_WORKING_DAYS = 3;
const bankChangeReadyAt = (from = new Date()) => {
  const date = new Date(from);
  let left = BANK_CHANGE_WORKING_DAYS;
  while (left > 0) {
    date.setTime(date.getTime() + 86400000);
    const day = new Date(date.getTime() + LAGOS_OFFSET_MS).getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return date;
};

const ticketError = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });

// Stays 0 unless TICKET_VAT_PERCENT is set on the server (VAT on Ingather's fee, not on the ticket).
const vatPercent = () => {
  const value = Number(process.env.TICKET_VAT_PERCENT);
  return Number.isFinite(value) && value > 0 && value <= 25 ? value : 0;
};

const feeFor = (price) => {
  const amount = Number(price) || 0;
  if (amount <= 0) return 0;
  const fee = (amount * FEE_PERCENT) / 100 + (amount > FLAT_FEE_ABOVE ? FEE_FLAT : 0);
  return Math.round(fee * (1 + vatPercent() / 100));
};

// { price, fee, guestPays, organiserGets } for one ticket.
const priceTicket = (price, feePayer) => {
  const fee = feeFor(price);
  return feePayer === 'organiser'
    ? { price, fee, guestPays: price, organiserGets: price - fee }
    : { price, fee, guestPays: price + fee, organiserGets: price };
};

// Midnight (Nigeria time) at the start of the Monday of the week `now` is in.
const mondayStart = (now = new Date()) => {
  const local = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday);
  return new Date(midnight - LAGOS_OFFSET_MS);
};
const nextMonday = (now = new Date()) => new Date(mondayStart(now).getTime() + WEEK_MS);
// The Monday an event's last 20% is paid: the first Monday after the event starts.
const finalPayoutDay = (eventDate) => (eventDate ? nextMonday(new Date(eventDate)) : null);

// What is owed for one event, counting only sales made before `salesBefore`.
//   earned: the organiser's share of those sales, after refunds. paid: already sent for this event.
const dueForEvent = ({ earned, paid, eventDate, salesBefore }) => {
  const finished = Boolean(eventDate) && new Date(eventDate).getTime() < salesBefore.getTime();
  const target = finished ? earned : Math.floor(Math.max(0, earned) * WEEKLY_SHARE);
  // Below zero means refunds came after a payout: it is taken from the organiser's next one.
  return { due: Math.round(target - paid), finished };
};

// ---------- Database ----------

// Everything about tickets is skipped until sql/2026-12-31-ticket-sales.sql has been run, so a backend
// that goes live first behaves exactly as before.
let readyState = { value: false, checkedAt: 0 };
const ticketsReady = async (queryable = pool) => {
  if (readyState.value) return true;
  if (Date.now() - readyState.checkedAt < 30000) return false;
  let value = false;
  try {
    const result = await queryable.query("SELECT to_regclass('public.ticket_bank_changes') AS found");
    value = Boolean(result?.rows?.[0]?.found);
  } catch (error) {
    value = false;
  }
  readyState = { value, checkedAt: Date.now() };
  return value;
};

const getSettings = async (queryable, preEventId) => {
  if (!(await ticketsReady())) return { selling: false, feePayer: 'guest' };
  const result = await queryable.query('SELECT selling, fee_payer FROM ticket_settings WHERE pre_event_id = $1', [preEventId]);
  const row = result.rows[0];
  return { selling: row?.selling === true, feePayer: row?.fee_payer || 'guest' };
};

// Map of tier id -> { sold, held }. Held = someone is paying for it right now.
const countByTier = async (queryable, preEventId, { exceptOrderId = null } = {}) => {
  if (!(await ticketsReady())) return new Map();
  const result = await queryable.query(
    `SELECT i.tier_id,
            COUNT(*) FILTER (WHERE o.status = 'paid' AND i.refunded_at IS NULL)::int AS sold,
            COUNT(*) FILTER (WHERE o.status = 'pending'
              AND o.hold_until + INTERVAL '${HOLD_GRACE_MINUTES} minutes' > NOW())::int AS held
       FROM ticket_items i JOIN ticket_orders o ON o.id = i.order_id
      WHERE o.pre_event_id = $1 AND o.id <> COALESCE($2::int, 0)
      GROUP BY i.tier_id`,
    [preEventId, exceptOrderId]
  );
  return new Map(result.rows.map((row) => [row.tier_id, { sold: row.sold, held: row.held }]));
};

const hasPaidOrders = async (queryable, preEventId) => {
  if (!(await ticketsReady())) return false;
  const result = await queryable.query(
    "SELECT 1 FROM ticket_orders WHERE pre_event_id = $1 AND status IN ('paid', 'refund_due') LIMIT 1",
    [preEventId]
  );
  return result.rows.length > 0;
};

// Money per event: earned before `salesBefore`, and what has been paid out. Optionally for one
// organiser or one event. event_starts_at keeps the latest date guests bought for, so moving an
// event earlier never releases the last 20% sooner.
const loadEventMoney = async (queryable, { salesBefore, churchId = null, preEventId = null }) => {
  const result = await queryable.query(
    `WITH sales AS (
       SELECT o.church_id, o.pre_event_id, MAX(o.event_title) AS event_title, MAX(o.event_starts_at) AS event_starts_at,
              COALESCE(SUM(CASE WHEN i.refunded_at IS NULL THEN i.organiser_share ELSE i.organiser_share - i.price END)
                FILTER (WHERE o.paid_at < $1), 0)::int AS earned,
              COALESCE(SUM(i.fee), 0)::int AS fees,
              COALESCE(SUM(i.organiser_share + i.fee) FILTER (WHERE o.paid_at < $1), 0)::int AS guests_paid,
              COALESCE(SUM(i.fee) FILTER (WHERE o.paid_at < $1), 0)::int AS fees_before,
              COALESCE(SUM(i.price) FILTER (WHERE i.refunded_at IS NOT NULL AND o.paid_at < $1), 0)::int AS refunded,
              COALESCE(SUM(i.price) FILTER (WHERE i.refunded_at IS NULL AND o.paid_at < $1), 0)::int AS sales
         FROM ticket_orders o JOIN ticket_items i ON i.order_id = o.id
        WHERE o.status = 'paid' AND o.total > 0
          AND ($2::int IS NULL OR o.church_id = $2) AND ($3::int IS NULL OR o.pre_event_id = $3)
        GROUP BY o.church_id, o.pre_event_id
     ), sent AS (
       SELECT l.pre_event_id, SUM(l.amount)::int AS paid
         FROM ticket_payout_lines l JOIN ticket_payouts p ON p.id = l.payout_id
        WHERE p.undone_at IS NULL
        GROUP BY l.pre_event_id
     )
     SELECT sales.*, COALESCE(sent.paid, 0)::int AS paid, pe.event_date, COALESCE(pe.title, sales.event_title) AS title
       FROM sales
       LEFT JOIN sent ON sent.pre_event_id = sales.pre_event_id
       LEFT JOIN pre_events pe ON pe.id = sales.pre_event_id
      ORDER BY sales.church_id, sales.pre_event_id`,
    [salesBefore, churchId, preEventId]
  );
  return result.rows.map((row) => {
    const dates = [row.event_date, row.event_starts_at].filter(Boolean).map((value) => new Date(value).getTime());
    const eventDate = dates.length ? new Date(Math.max(...dates)) : null;
    return {
      churchId: row.church_id,
      preEventId: row.pre_event_id,
      title: row.title,
      eventDate,
      earned: row.earned,
      sales: row.sales,
      fees: row.fees,
      // earned = guestsPaid - feesBefore - refunded, all for sales before `salesBefore`.
      guestsPaid: row.guests_paid,
      feesBefore: row.fees_before,
      refunded: row.refunded,
      paid: row.paid,
      ...dueForEvent({ earned: row.earned, paid: row.paid, eventDate, salesBefore })
    };
  });
};

module.exports = {
  FEE_PERCENT,
  FEE_FLAT,
  FLAT_FEE_ABOVE,
  WEEKLY_SHARE,
  MAX_PER_ORDER,
  HOLD_MINUTES,
  HOLD_GRACE_MINUTES,
  MIN_PRICE,
  MAX_PRICE,
  MAX_QUANTITY,
  REFUND_DAYS,
  refundDueBy,
  BANK_CHANGE_WORKING_DAYS,
  bankChangeReadyAt,
  ticketError,
  feeFor,
  priceTicket,
  mondayStart,
  nextMonday,
  finalPayoutDay,
  dueForEvent,
  ticketsReady,
  getSettings,
  countByTier,
  hasPaidOrders,
  loadEventMoney,
  _resetForTests: () => { readyState = { value: false, checkedAt: 0 }; }
};
