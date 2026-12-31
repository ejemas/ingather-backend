// Payout reminders (Jan 2027). All times are Nigeria time.
//   coming       Friday from 10 AM: organisers with money coming on Monday
//   no_bank      Friday from 10 AM: the same, but there is no bank account to pay
//   event_close  from 10 AM, 3 days before an event that sold tickets: when the last 20% comes
//   owner        Monday from 8 AM: the owners, who to pay and which refunds are waiting
// Every reminder is written in payout_reminders before it is sent, so nobody gets the same one twice,
// even if the server restarts. Nothing here moves money.
const pool = require('../config/database');
const { ticketsReady, mondayStart, nextMonday, finalPayoutDay, loadEventMoney } = require('./ticketSales');
const { suspendedIds } = require('./suspension');
const { sendPayoutReminderEmail } = require('./emailService');
const { sendOwnerPayoutReminder } = require('./adminEmails');

const KINDS = ['coming', 'no_bank', 'event_close', 'owner'];
const LAGOS_OFFSET_MS = 3600000; // UTC+1 all year
const DAY_MS = 86400000;
const FRIDAY_HOUR = 10;
const EVENT_HOUR = 10;
const MONDAY_HOUR = 8;
const LAST_HOUR = 20; // nothing goes out late at night if the server was down in the day
const EVENT_CLOSE_DAYS = 3;
const MAX_ATTEMPTS = 3;

const isMissingTable = (error) => error?.code === '42P01';
const lagos = (now) => new Date(now.getTime() + LAGOS_OFFSET_MS);
const dayKey = (value) => lagos(new Date(value)).toISOString().slice(0, 10);

// Which reminders are due at this moment.
const dueKinds = (now = new Date()) => {
  const local = lagos(now);
  const day = local.getUTCDay();
  const hour = local.getUTCHours();
  const kinds = [];
  if (hour >= LAST_HOUR) return kinds;
  if (day === 5 && hour >= FRIDAY_HOUR) kinds.push('coming', 'no_bank');
  if (hour >= EVENT_HOUR) kinds.push('event_close');
  if (day === 1 && hour >= MONDAY_HOUR) kinds.push('owner');
  return kinds;
};

// The Friday (10 AM) before the next payday, and whether it has passed.
const fridaySend = (now = new Date()) => {
  const at = new Date(nextMonday(now).getTime() - 3 * DAY_MS + FRIDAY_HOUR * 3600000);
  return { at, passed: at.getTime() <= now.getTime() };
};

const getSettings = async () => {
  const rows = (await pool.query('SELECT kind, enabled FROM payout_reminder_settings')).rows;
  const saved = Object.fromEntries(rows.map((row) => [row.kind, row.enabled]));
  return Object.fromEntries(KINDS.map((kind) => [kind, saved[kind] !== false]));
};

const loadPeople = async (ids) => {
  if (!ids.length) return new Map();
  const rows = (await pool.query(
    `SELECT c.id, c.church_name, c.branch_name, c.email, b.bank_name, b.account_number,
            EXISTS (SELECT 1 FROM ticket_payouts p WHERE p.church_id = c.id AND p.undone_at IS NULL) AS paid_before
       FROM churches c LEFT JOIN ticket_bank_accounts b ON b.church_id = c.id WHERE c.id = ANY($1::int[])`, [ids]
  )).rows;
  return new Map(rows.map((row) => [row.id, row]));
};

// Organisers with something due for sales before `salesBefore`, biggest first. Suspended ones are left out.
const organisersDue = async (salesBefore) => {
  const suspended = await suspendedIds();
  const groups = new Map();
  (await loadEventMoney(pool, { salesBefore })).forEach((event) => {
    if (suspended.has(event.churchId)) return;
    const group = groups.get(event.churchId) || { churchId: event.churchId, due: 0, kept: 0, events: [] };
    group.due += event.due;
    group.kept += Math.max(0, event.earned - event.paid - event.due);
    if (event.due !== 0) group.events.push({ title: event.title, amount: event.due, eventDate: event.eventDate });
    groups.set(event.churchId, group);
  });
  const list = [...groups.values()].filter((group) => group.due > 0).sort((a, b) => b.due - a.due);
  const people = await loadPeople(list.map((group) => group.churchId));
  return list.filter((group) => people.has(group.churchId)).map((group) => ({ ...group, person: people.get(group.churchId) }));
};

// Money for the coming Monday, with the reminder each organiser gets.
const upcoming = async (now = new Date()) => {
  const payday = nextMonday(now);
  const list = await organisersDue(payday);
  return { payday, list: list.map((group) => ({ ...group, kind: group.person.account_number ? 'coming' : 'no_bank', dedupe: `week:${dayKey(payday)}:${group.churchId}` })) };
};

// Events that sold tickets and start within 3 days.
const closeEvents = async (now = new Date()) => {
  const suspended = await suspendedIds();
  const today = Date.parse(`${dayKey(now)}T00:00:00Z`);
  const rows = (await loadEventMoney(pool, { salesBefore: new Date(now.getTime() + 60000) })).filter((event) => {
    if (!event.eventDate || !event.preEventId || suspended.has(event.churchId) || event.earned - event.paid <= 0) return false;
    if (event.eventDate.getTime() <= now.getTime()) return false;
    return (Date.parse(`${dayKey(event.eventDate)}T00:00:00Z`) - today) / DAY_MS <= EVENT_CLOSE_DAYS;
  });
  const people = await loadPeople([...new Set(rows.map((event) => event.churchId))]);
  return rows.filter((event) => people.has(event.churchId)).map((event) => ({
    ...event, person: people.get(event.churchId), dedupe: `event:${event.preEventId}:${dayKey(event.eventDate)}`
  }));
};

// Takes the right to send one reminder. False if it was sent already, or is being sent now.
const claim = async ({ dedupe, kind, churchId = null }) => (await pool.query(
  `INSERT INTO payout_reminders (dedupe, kind, church_id) VALUES ($1, $2, $3)
   ON CONFLICT (dedupe) DO UPDATE SET status = 'sending', attempts = payout_reminders.attempts + 1, kind = EXCLUDED.kind
     WHERE payout_reminders.status = 'failed' AND payout_reminders.attempts < ${MAX_ATTEMPTS}
   RETURNING dedupe`,
  [dedupe, kind, churchId]
)).rows.length > 0;

const finish = (dedupe, sent) => pool.query(
  sent
    ? "UPDATE payout_reminders SET status = 'sent', sent_at = NOW() WHERE dedupe = $1"
    : "UPDATE payout_reminders SET status = 'failed' WHERE dedupe = $1",
  [dedupe]
);

const deliver = async (key, send) => {
  if (!(await claim(key))) return { claimed: false, sent: false };
  let sent = false;
  try {
    sent = Boolean((await send())?.sent);
  } catch (error) {
    console.error(`Payout reminder ${key.dedupe} failed:`, error.message || error);
  }
  await finish(key.dedupe, sent);
  return { claimed: true, sent };
};

const sendWeekly = (item, payday) => deliver({ dedupe: item.dedupe, kind: item.kind, churchId: item.churchId }, () => sendPayoutReminderEmail({
  kind: item.kind, email: item.person.email, organizerName: item.person.church_name, payday, events: item.events, total: item.due, kept: item.kept,
  bankName: item.person.bank_name, accountEnding: String(item.person.account_number || '').slice(-4)
}));

const sendEventClose = (event) => deliver({ dedupe: event.dedupe, kind: 'event_close', churchId: event.churchId }, () => sendPayoutReminderEmail({
  kind: 'event_close', email: event.person.email, organizerName: event.person.church_name, eventTitle: event.title, eventDay: event.eventDate,
  finalDay: finalPayoutDay(event.eventDate), events: [], total: event.earned - event.paid, kept: 0,
  bankName: event.person.bank_name, accountEnding: String(event.person.account_number || '').slice(-4)
}));

const sendOwners = async (now) => {
  const list = await organisersDue(mondayStart(now));
  const refunds = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::int AS total FROM ticket_refunds WHERE status = 'to_send'")).rows[0];
  if (!list.length && !refunds.n) return 0;
  const owners = (await pool.query("SELECT id, email, full_name FROM admin_users WHERE role = 'owner' AND disabled_at IS NULL AND joined_at IS NOT NULL")).rows;
  const link = `${(process.env.ADMIN_URL || 'https://ingather.app').replace(/\/+$/, '').replace(/\/admin$/, '')}/admin/payouts`;
  let sent = 0;
  for (const owner of owners) {
    // eslint-disable-next-line no-await-in-loop
    const result = await deliver({ dedupe: `owner:${dayKey(now)}:${owner.id}`, kind: 'owner' }, () => sendOwnerPayoutReminder({
      to: owner.email, name: owner.full_name, total: list.reduce((sum, item) => sum + item.due, 0), refunds: refunds.n, refundsTotal: refunds.total, link,
      organisers: list.map((item) => ({ name: item.person.church_name, amount: item.due, firstPayout: !item.person.paid_before, hasBank: Boolean(item.person.account_number) }))
    }));
    if (result.sent) sent += 1;
  }
  return sent;
};

const runPayoutReminders = async (now = new Date()) => {
  const kinds = dueKinds(now);
  if (!kinds.length || !(await ticketsReady())) return 0;
  const on = await getSettings();
  let sent = 0;
  if (kinds.includes('coming') && (on.coming || on.no_bank)) {
    const { payday, list } = await upcoming(now);
    for (const item of list) if (on[item.kind] && (await sendWeekly(item, payday)).sent) sent += 1;
  }
  if (kinds.includes('event_close') && on.event_close) {
    for (const event of await closeEvents(now)) if ((await sendEventClose(event)).sent) sent += 1;
  }
  if (kinds.includes('owner') && on.owner) sent += await sendOwners(now);
  return sent;
};

let timer = null;
let running = false;
const startPayoutReminders = () => {
  if (timer || process.env.NODE_ENV === 'test') return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await runPayoutReminders(); } catch (error) {
      // Quiet until sql/2027-01-02-admin-update.sql has run.
      if (!isMissingTable(error)) console.error('Payout reminders error:', error.message || error);
    } finally { running = false; }
  }, 5 * 60 * 1000);
  if (timer.unref) timer.unref();
};

module.exports = { KINDS, isMissingTable, dueKinds, fridaySend, getSettings, upcoming, closeEvents, sendWeekly, runPayoutReminders, startPayoutReminders };
