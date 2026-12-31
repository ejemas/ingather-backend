// Personalized links (Jan 2027): ingather.app/<name> opens an RSVP or ticket page.
// The page's own /rsvp/<slug> address never changes, so links, flyers and QR passes already shared
// keep working. Table: event_links (sql/2027-01-01-event-links.sql).
const pool = require('../config/database');

const PUBLIC_FRONTEND_ORIGIN = 'https://ingather.app';

const MIN_NAME = 3;
const MAX_NAME = 40;
const MAX_NAMES_PER_PAGE = 5;

// Ingather's own pages, folders and names people could mistake for Ingather. Any new page added to
// the website (frontend/src/App.js) belongs here too.
const RESERVED = new Set([
  'about', 'account', 'accounts', 'admin', 'api', 'app', 'apps', 'assets', 'auth', 'billing', 'blog', 'careers',
  'checkin', 'check-in', 'cities', 'city', 'city-invite', 'confirm-device', 'contact', 'create', 'create-event',
  'create-program', 'dashboard', 'discover', 'docs', 'download', 'email', 'emails', 'event', 'events', 'faq', 'faqs', 'features', 'flyer',
  'forgot-password', 'free', 'help', 'home', 'images', 'index', 'ingada', 'jobs', 'landing', 'legal', 'login', 'logout',
  'manifest', 'media', 'new', 'nomba', 'notifications', 'official', 'organizer', 'organizers', 'partners', 'pass', 'pay',
  'payment', 'payments', 'payout', 'payouts', 'plans', 'pre-event', 'pre-events', 'press', 'pricing', 'privacy',
  'profile', 'program', 'programs', 'refund', 'refunds', 'register', 'reset-password', 'rsvp', 'rsvp-checkin',
  'rsvp-scanner', 'scan', 'scanner', 'security', 'settings', 'sign-in', 'sign-up', 'signin', 'signup', 'static',
  'status', 'support', 'team', 'terms', 'test', 'ticket', 'tickets', 'undefined', 'null', 'user', 'users', 'verify',
  'verify-email', 'waitlist', 'www'
]);

const isMissingTable = (error) => error?.code === '42P01';

const cleanName = (value) => String(value ?? '').trim().toLowerCase();

// What is wrong with a name, or null. The browser shows the same words.
const nameProblem = (name) => {
  if (name.length < MIN_NAME) return `Use at least ${MIN_NAME} letters or numbers.`;
  if (name.length > MAX_NAME) return `Use up to ${MAX_NAME} characters.`;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return 'Use letters, numbers and single dashes. Start and end with a letter or number.';
  if (RESERVED.has(name) || name.startsWith('ingather')) return 'Ingather uses this name. Try another one.';
  return null;
};

// Names the Ingather team removed and blocked. Before sql/2027-01-02-admin-update.sql has run, none are.
const isNameBlocked = async (name) => {
  try {
    return ((await pool.query('SELECT 1 FROM event_link_blocks WHERE name = $1', [name])).rows || []).length > 0;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return false;
  }
};

const linkUrl = (name) => `${PUBLIC_FRONTEND_ORIGIN}/${name}`;

// Puts the personalized link on pages about to be sent to their organiser. Never throws: without the
// table, or on any problem, pages keep their normal link.
const withPersonalLinks = async (pages) => {
  const list = Array.isArray(pages) ? pages : [pages];
  if (list.length === 0) return pages;
  try {
    const result = await pool.query(
      'SELECT pre_event_id, name FROM event_links WHERE is_current AND pre_event_id = ANY($1::int[])',
      [list.map((page) => page.id)]
    );
    const names = new Map(result.rows.map((row) => [row.pre_event_id, row.name]));
    list.forEach((page) => {
      const name = names.get(page.id);
      if (name) { page.linkName = name; page.publicUrl = linkUrl(name); }
    });
  } catch (error) {
    if (!isMissingTable(error)) console.error('Personalized link lookup failed:', error.message);
  }
  return pages;
};

module.exports = { MIN_NAME, MAX_NAME, MAX_NAMES_PER_PAGE, RESERVED, cleanName, isMissingTable, isNameBlocked, linkUrl, nameProblem, withPersonalLinks };
