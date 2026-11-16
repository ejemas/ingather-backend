// Protection for the public RSVP form (security update, Nov 2026):
// - a cap on how many public RSVPs one event can take in an hour,
// - no web links in names (they appear in the QR email, so a link could be used to spread scams),
// - an "unusual activity" alert to the organiser's notifications and the Ingather admin dashboard.
//   QR emails are never paused by this; the alert only tells people to take a look.
// The per-network limits live in routes/preEventRoutes.js.
const pool = require('../config/database');

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const eventHourlyCap = () => positiveInt(process.env.RSVP_EVENT_HOURLY_CAP, 600);
const alertHourlyThreshold = () => positiveInt(process.env.RSVP_ALERT_HOURLY_THRESHOLD, 150);
const ALERT_COOLDOWN_HOURS = 6;

const EVENT_BUSY_MESSAGE = 'This event is getting a lot of RSVPs right now. Please try again in a few minutes.';
const NAME_LINK_MESSAGE = 'Please enter your name without web links.';

// Catches http(s)://, www. and anything that looks like a web address (example.com, bit.ly/x),
// while leaving ordinary names alone ("St. John", "J.Okafor", "Mrs. Ade").
const WEB_LINK_PATTERN = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|info|biz|io|co|ly|ng|me|app|xyz|top|site|online|link|click|live|shop|club|store|ru|cn|tk|ml|ga|cf|gq|gl|to|cc|us|uk|in|gg|bit|page|tv|ai)\b)/i;
const containsWebLink = (value) => WEB_LINK_PATTERN.test(String(value || ''));

// Public RSVPs this event received in the last hour. pre_event_rsvps.created_at is stored without a
// time zone, in the database's own time, so it is compared with LOCALTIMESTAMP (the same clock).
const countRecentPublicRsvps = async (preEventId, db = pool) => {
  const result = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM pre_event_rsvps
      WHERE pre_event_id = $1
        AND registration_source = 'public'
        AND created_at > LOCALTIMESTAMP - INTERVAL '1 hour'`,
    [preEventId]
  );
  return result.rows[0].n;
};

const isEventOverHourlyCap = async (preEventId) => (await countRecentPublicRsvps(preEventId)) >= eventHourlyCap();

const alertCopy = (preEvent, count) => ({
  title: `Unusual RSVP activity: ${String(preEvent.title || 'your event').slice(0, 180)}`,
  message: `Your RSVP page for "${preEvent.title || 'your event'}" received ${count} RSVPs in the last hour, much more than usual. `
    + 'If you were not expecting this, check your guest list for fake or repeated entries. '
    + 'QR passes are still being emailed as normal. If something looks wrong, contact us from Help.'
});

// Called after a public RSVP is saved. Never throws, and never stops or delays an email.
const checkRsvpVolume = async (preEvent) => {
  try {
    const count = await countRecentPublicRsvps(preEvent.id);
    if (count < alertHourlyThreshold()) return null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // One alert at a time per event, even when many RSVPs arrive at once.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rsvp-volume-alert:${preEvent.id}`]);
      const recent = await client.query(
        `SELECT 1 FROM rsvp_volume_alerts
          WHERE pre_event_id = $1 AND created_at > NOW() - make_interval(hours => $2)
          LIMIT 1`,
        [preEvent.id, ALERT_COOLDOWN_HOURS]
      );
      if (recent.rows.length > 0) {
        await client.query('ROLLBACK');
        return null;
      }

      const alert = await client.query(
        `INSERT INTO rsvp_volume_alerts (pre_event_id, church_id, rsvp_count, window_minutes)
         VALUES ($1, $2, $3, 60)
         RETURNING id`,
        [preEvent.id, preEvent.church_id || null, count]
      );

      if (preEvent.church_id) {
        const copy = alertCopy(preEvent, count);
        await client.query(
          'INSERT INTO notifications (title, message, church_id) VALUES ($1, $2, $3)',
          [copy.title, copy.message, preEvent.church_id]
        );
      }

      await client.query('COMMIT');
      console.warn(`Unusual RSVP activity: event ${preEvent.id} received ${count} public RSVPs in an hour (alert ${alert.rows[0].id}).`);
      return alert.rows[0].id;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => null);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error(`RSVP activity check failed (event ${preEvent?.id}):`, error.message);
    return null;
  }
};

module.exports = {
  containsWebLink,
  countRecentPublicRsvps,
  isEventOverHourlyCap,
  checkRsvpVolume,
  eventHourlyCap,
  alertHourlyThreshold,
  EVENT_BUSY_MESSAGE,
  NAME_LINK_MESSAGE
};
