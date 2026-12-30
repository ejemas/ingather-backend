// Plans and guest limits (Dec 2026). Prices and limits live here only; the browser never sends a price.
//
// How many guests an RSVP page can take (the biggest that applies wins):
//   - a paid or given plan for that page (Single 1,000, Large 5,000, HQ Event 1,000 or 5,000);
//   - Recurring (own account) or HQ Monthly (own HQ, or the city's HQ): 1,000 per page;
//   - otherwise Free: 100 guests, for one upcoming page at a time (the earliest created).
// Cities linked to an HQ are billed through the HQ, so they have no Free allowance of their own.
// Limits only stop NEW RSVPs. Guests already registered and check-in are never affected.
const pool = require('../config/database');
const { ticketsReady } = require('./ticketSales');

const FREE_GUEST_LIMIT = 100;
const MONTHLY_GUEST_LIMIT = 1000;
const UPCOMING_GRACE_SQL = "NOW() - INTERVAL '12 hours'"; // same "upcoming" rule as the Cities page

const PLAN_PRICES = {
  single: 5000,
  large: 9999,
  recurring: 15000,
  hqEventBase: 10000,
  hqEventCityStandard: 4000,
  hqEventCityLarge: 8000,
  hqMonthlyBase: 20000,
  hqMonthlyPerCity: 10000
};

const EVENT_PLAN_LIMITS = { single: 1000, large: 5000 };
const HQ_CITY_SIZES = { standard: 1000, large: 5000 };

const PLAN_LABELS = {
  free: 'Free',
  single: 'Single event',
  large: 'Large event',
  recurring: 'Recurring',
  hq_event: 'HQ Event',
  hq_monthly: 'HQ Monthly'
};

const planError = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });

// Latest end date of an active monthly plan for this account, or null.
const activeMonthlyPlan = async (queryable, churchId, plan) => {
  const result = await queryable.query(
    `SELECT MAX(ends_at) AS ends_at
       FROM billing_account_plans
      WHERE church_id = $1 AND plan = $2 AND starts_at <= NOW() AND ends_at > NOW()`,
    [churchId, plan]
  );
  return result.rows[0]?.ends_at || null;
};

const countGuests = async (queryable, preEventId) => {
  // Guests who paid for a ticket don't use up the plan: Ingather's ticket fee covers them.
  const withoutPaid = (await ticketsReady()) ? ' AND COALESCE(ticket_price, 0) = 0' : '';
  const result = await queryable.query(
    `SELECT COUNT(*)::int AS total FROM pre_event_rsvps WHERE pre_event_id = $1${withoutPaid}`,
    [preEventId]
  );
  return result.rows[0]?.total || 0;
};

// { limit, plan, label, reason } for one RSVP page. reason explains a 0 limit:
//   'free_in_use' (another upcoming page already uses the Free plan) or 'hq_billed' (a city page
//   that its HQ hasn't covered yet).
const getGuestAllowance = async (queryable, preEvent) => {
  const preEventId = preEvent.id;
  const churchResult = await queryable.query(
    'SELECT id, parent_church_id FROM churches WHERE id = $1',
    [preEvent.church_id]
  );
  const church = churchResult.rows[0] || { id: preEvent.church_id, parent_church_id: null };
  const hqId = church.parent_church_id || null;

  const options = [];
  const eventPlan = await queryable.query(
    'SELECT plan, guest_limit FROM billing_event_plans WHERE pre_event_id = $1',
    [preEventId]
  );
  if (eventPlan.rows[0]) {
    options.push({ limit: eventPlan.rows[0].guest_limit, plan: eventPlan.rows[0].plan });
  }

  const recurringEnds = await activeMonthlyPlan(queryable, church.id, 'recurring');
  if (recurringEnds) options.push({ limit: MONTHLY_GUEST_LIMIT, plan: 'recurring', endsAt: recurringEnds });

  const hqMonthlyEnds = await activeMonthlyPlan(queryable, hqId || church.id, 'hq_monthly');
  if (hqMonthlyEnds) options.push({ limit: MONTHLY_GUEST_LIMIT, plan: 'hq_monthly', endsAt: hqMonthlyEnds });

  if (options.length > 0) {
    const best = options.reduce((a, b) => (b.limit > a.limit ? b : a));
    return { ...best, label: PLAN_LABELS[best.plan], reason: null };
  }

  if (hqId) {
    return { limit: 0, plan: 'free', label: PLAN_LABELS.free, reason: 'hq_billed' };
  }

  // Free: only the earliest-created upcoming page without a paid plan takes RSVPs.
  // Pages that sell tickets don't use up the one free page.
  const notSelling = (await ticketsReady())
    ? 'AND NOT EXISTS (SELECT 1 FROM ticket_settings ts WHERE ts.pre_event_id = pe.id AND ts.selling)'
    : '';
  const earlier = await queryable.query(
    `SELECT pe.id
       FROM pre_events pe
       LEFT JOIN billing_event_plans bep ON bep.pre_event_id = pe.id
      WHERE pe.church_id = $1
        AND pe.id <> $2
        AND bep.id IS NULL
        ${notSelling}
        AND pe.event_date >= ${UPCOMING_GRACE_SQL}
        AND (pe.created_at, pe.id) < (SELECT created_at, id FROM pre_events WHERE id = $2)
      LIMIT 1`,
    [church.id, preEventId]
  );
  if (earlier.rows[0]) {
    return { limit: 0, plan: 'free', label: PLAN_LABELS.free, reason: 'free_in_use', freeEventId: earlier.rows[0].id };
  }
  return { limit: FREE_GUEST_LIMIT, plan: 'free', label: PLAN_LABELS.free, reason: null };
};

// Can `adding` more guests join this page? Returns { ok, limit, used, allowance }.
const checkGuestRoom = async (queryable, preEvent, adding = 1) => {
  const allowance = await getGuestAllowance(queryable, preEvent);
  const used = await countGuests(queryable, preEvent.id);
  return { ok: used + adding <= allowance.limit, limit: allowance.limit, used, allowance };
};

// Same as checkGuestRoom, but if the plan tables aren't in the database yet (backend deployed before the
// SQL ran), limits are skipped instead of breaking RSVPs.
const safeCheckGuestRoom = async (queryable, preEvent, adding = 1) => {
  try {
    return await checkGuestRoom(queryable, preEvent, adding);
  } catch (error) {
    if (error && error.code === '42P01') {
      console.warn('Plan tables missing: run sql/2026-12-23-plans-payments.sql. Guest limits are off until then.');
      return { ok: true, skipped: true };
    }
    throw error;
  }
};

// What the organiser sees when they hit a limit.
const organiserLimitMessage = ({ allowance, limit, used }, adding = 1) => {
  if (allowance.reason === 'hq_billed') {
    return 'Your HQ activates plans for this city. Ask your HQ to cover this event before adding guests.';
  }
  if (allowance.reason === 'free_in_use') {
    return 'The Free plan covers one upcoming event at a time. Upgrade this event to add guests.';
  }
  const room = Math.max(0, limit - used);
  // Above the biggest plan there is nothing to upgrade to: those events are priced one by one.
  const next = limit >= EVENT_PLAN_LIMITS.large ? 'Contact us from the Help page to add more.' : 'Upgrade the event to add more.';
  if (adding > 1 && room > 0) {
    return `This event's ${allowance.label} plan allows ${limit.toLocaleString()} guests, so only ${room.toLocaleString()} more can be added. ${next}`;
  }
  return `This event has reached its ${allowance.label} plan limit of ${limit.toLocaleString()} guests. ${next}`;
};

const PUBLIC_FULL_MESSAGE = 'Registration for this event is full.';

// ---------- Prices ----------

const priceFor = ({ plan, cityCount = 0, items = [] }) => {
  if (plan === 'single') return PLAN_PRICES.single;
  if (plan === 'large') return PLAN_PRICES.large;
  if (plan === 'recurring') return PLAN_PRICES.recurring;
  if (plan === 'hq_monthly') return PLAN_PRICES.hqMonthlyBase + PLAN_PRICES.hqMonthlyPerCity * cityCount;
  if (plan === 'hq_event') {
    return items.reduce(
      (sum, item) => sum + (item.size === 'large' ? PLAN_PRICES.hqEventCityLarge : PLAN_PRICES.hqEventCityStandard),
      PLAN_PRICES.hqEventBase
    );
  }
  throw planError(400, 'Choose a valid plan.', 'BAD_PLAN');
};

module.exports = {
  FREE_GUEST_LIMIT,
  MONTHLY_GUEST_LIMIT,
  PLAN_PRICES,
  EVENT_PLAN_LIMITS,
  HQ_CITY_SIZES,
  PLAN_LABELS,
  PUBLIC_FULL_MESSAGE,
  planError,
  activeMonthlyPlan,
  countGuests,
  getGuestAllowance,
  checkGuestRoom,
  safeCheckGuestRoom,
  organiserLimitMessage,
  priceFor
};
