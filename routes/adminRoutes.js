// Routes for the Ingather team's admin dashboard, all under /api/admin.
// This router has its own CORS (with cookies), body parser, rate limits and headers,
// so nothing here changes how the rest of the API behaves.
const express = require('express');
const cors = require('cors');
const createRateLimiter = require('../middleware/rateLimit');
const { requireAdmin, requirePasswordStage, requireRole, requireSection } = require('../middleware/adminAuth');
const auth = require('../controllers/adminAuthController');
const overview = require('../controllers/adminOverviewController');
const waitlist = require('../controllers/adminWaitlistController');
const orgs = require('../controllers/adminOrgsController');
const events = require('../controllers/adminEventsController');
const help = require('../controllers/adminHelpController');
const broadcasts = require('../controllers/adminBroadcastsController');
const team = require('../controllers/adminTeamController');
const activity = require('../controllers/adminActivityController');
const interns = require('../controllers/adminInternsController');
const payouts = require('../controllers/adminPayoutsController');
const payments = require('../controllers/adminPaymentsController');
const orders = require('../controllers/adminOrdersController');
const links = require('../controllers/adminLinksController');
const reminders = require('../controllers/adminRemindersController');

const router = express.Router();

const adminOrigins = () => [
  process.env.ADMIN_URL,
  ...(process.env.ADMIN_ORIGINS || '').split(',').map((origin) => origin.trim()),
  process.env.FRONTEND_URL,
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://ingather.app',
  'https://www.ingather.app',
  'https://admin.ingather.app'
].filter(Boolean);

router.use(cors({
  origin(origin, callback) {
    if (!origin || adminOrigins().includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Admin-CSRF', 'X-File-Name'],
  exposedHeaders: ['Content-Disposition'],
  credentials: true,
  maxAge: 600
}));

router.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

router.use(express.json({ limit: '50kb' }));

const ipKey = (req) => `admin:${req.ip || 'unknown'}:${req.path}`;
const general = createRateLimiter({ windowMs: 60 * 1000, max: 120, keyGenerator: (req) => `admin:${req.ip || 'unknown'}` });
const signIn = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, keyGenerator: ipKey, message: 'Too many sign-in tries from here. Wait 15 minutes and try again.' });
const emailCode = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 3, keyGenerator: ipKey, message: 'You asked for a few codes already. Wait 15 minutes, or use your app.' });

router.use(general);

// Sign-in
router.get('/auth/status', auth.getStatus);
router.post('/auth/login', signIn, auth.login);
router.get('/auth/setup', requirePasswordStage, auth.getSetup);
router.post('/auth/setup', signIn, requirePasswordStage, auth.confirmSetup);
router.post('/auth/verify', signIn, requirePasswordStage, auth.verify);
router.post('/auth/email-code', emailCode, requirePasswordStage, auth.sendEmailCode);
router.get('/auth/me', requireAdmin, auth.me);
router.post('/auth/logout', auth.logout);

// Overview (everyone on the team can look)
router.get('/overview', requireAdmin, requireRole('viewer'), requireSection('overview'), overview.getOverview);
router.get('/overview/money', requireAdmin, requireRole('owner'), overview.getMoney);
router.get('/summary', requireAdmin, requireRole('viewer'), overview.getSummary);
router.get('/rsvp-alerts', requireAdmin, requireRole('viewer'), requireSection('overview'), overview.getRsvpAlerts);

// Waitlist: everyone can look; admins and owners can invite and reject.
// Admins only see people waiting, so exporting and taking back invites is for the owner.
const afterChange = (req, res, next) => { overview.clearSummaryCache(); next(); };
const actions = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyGenerator: (req) => `admin-actions:${req.ip || 'unknown'}`, message: 'That is a lot of changes at once. Wait a minute and try again.' });
router.get('/waitlist', requireAdmin, requireRole('viewer'), waitlist.listLeads);
router.get('/waitlist/export', requireAdmin, requireRole('owner'), waitlist.exportLeads);
router.post('/waitlist/:id/invite', requireAdmin, requireRole('admin'), actions, afterChange, waitlist.inviteLead);
router.post('/waitlist/:id/reject', requireAdmin, requireRole('admin'), actions, afterChange, waitlist.rejectLead);
router.post('/waitlist/:id/revoke', requireAdmin, requireRole('owner'), actions, afterChange, waitlist.revokeInvite);

// Organisations: locked for admins. Viewers can look; owners can export.
router.get('/orgs', requireAdmin, requireRole('viewer'), requireSection('orgs'), orgs.listOrgs);
router.get('/orgs/export', requireAdmin, requireRole('admin'), requireSection('orgs'), orgs.exportOrgs);
router.get('/orgs/:id', requireAdmin, requireRole('viewer'), requireSection('orgs'), orgs.getOrg);
router.post('/orgs/:id/suspend', requireAdmin, requireRole('owner'), actions, afterChange, orgs.suspendOrg);
router.post('/orgs/:id/unsuspend', requireAdmin, requireRole('owner'), actions, afterChange, orgs.unsuspendOrg);

// Events: locked for admins. Viewers can look; owners can export.
router.get('/events', requireAdmin, requireRole('viewer'), requireSection('events'), events.listEvents);
router.get('/events/export', requireAdmin, requireRole('admin'), requireSection('events'), events.exportEvents);
router.get('/events/:id', requireAdmin, requireRole('viewer'), requireSection('events'), events.getEvent);

// Help tickets: everyone can read; admins and owners can reply, solve and assign.
router.get('/help', requireAdmin, requireRole('viewer'), help.listTickets);
router.get('/help/:number', requireAdmin, requireRole('viewer'), afterChange, help.getTicket);
router.post('/help/:number/reply', requireAdmin, requireRole('admin'), actions, afterChange, help.replyToTicket);
router.post('/help/:number/status', requireAdmin, requireRole('admin'), actions, afterChange, help.setStatus);
router.post('/help/:number/assign', requireAdmin, requireRole('admin'), actions, help.assignTicket);

// Broadcasts: everyone can see what was sent; admins and owners can send, with a fresh code.
const broadcastSends = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10, keyGenerator: (req) => `admin-broadcast:${req.ip || 'unknown'}`, message: 'Too many tries. Wait 15 minutes, then try again.' });
router.get('/broadcasts', requireAdmin, requireRole('viewer'), broadcasts.listBroadcasts);
router.post('/broadcasts/test', requireAdmin, requireRole('admin'), actions, broadcasts.sendTest);
router.post('/broadcasts', requireAdmin, requireRole('admin'), broadcastSends, broadcasts.sendBroadcast);
router.post('/broadcasts/:id/delete', requireAdmin, requireRole('admin'), broadcastSends, broadcasts.deleteBroadcast);

// Team: everyone can see who has access; only owners can change it (each change asks for a fresh code).
const teamChanges = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, keyGenerator: (req) => `admin-team:${req.ip || 'unknown'}`, message: 'Too many tries. Wait 15 minutes, then try again.' });
router.get('/team', requireAdmin, requireRole('viewer'), requireSection('team'), team.listTeam);
router.post('/team', requireAdmin, requireRole('owner'), teamChanges, team.addPerson);
router.post('/team/:id/role', requireAdmin, requireRole('owner'), teamChanges, team.changeRole);
router.post('/team/:id/remove', requireAdmin, requireRole('owner'), teamChanges, team.removePerson);
router.post('/team/:id/reset-two-step', requireAdmin, requireRole('owner'), teamChanges, team.resetTwoStep);
router.post('/team/:id/resend', requireAdmin, requireRole('owner'), teamChanges, team.resendInvite);
// Invite link for a new team member (no sign-in yet, so no session or CSRF; the link itself is the secret).
router.get('/join/:token', signIn, team.checkInvite);
router.post('/join', signIn, team.acceptInvite);

// Activity log: the owner only. Read only; nothing here can change or remove an entry.
router.get('/activity', requireAdmin, requireRole('owner'), activity.listActivity);
router.get('/activity/export', requireAdmin, requireRole('owner'), activity.exportActivity);

// Interns: certificates that employers check on ingather.app/verify. Locked for admins (helpers).
// Viewers can look; only owners can add, change, revoke or delete.
const internChanges = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 60, keyGenerator: (req) => `admin-interns:${req.ip || 'unknown'}`, message: 'Too many changes at once. Wait a few minutes and try again.' });
// The certificate file is sent as the request body itself (PDF, PNG or JPEG, up to 5 MB).
const certificateBody = (req, res, next) => express.raw({ type: () => true, limit: '5mb' })(req, res, (error) => {
  if (!error) return next();
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'That file is too large. Use one under 5 MB.' });
  return res.status(400).json({ error: 'Could not read that file. Please try again.' });
});
router.get('/interns', requireAdmin, requireRole('viewer'), requireSection('interns'), interns.listInterns);
router.post('/interns', requireAdmin, requireRole('owner'), internChanges, interns.createIntern);
router.get('/interns/:id/file', requireAdmin, requireRole('viewer'), requireSection('interns'), interns.getFile);
router.put('/interns/:id/file', requireAdmin, requireRole('owner'), internChanges, certificateBody, interns.uploadFile);
router.post('/interns/:id/file/remove', requireAdmin, requireRole('owner'), internChanges, interns.removeFile);
router.post('/interns/:id/revoke', requireAdmin, requireRole('owner'), internChanges, interns.setRevoked);
router.post('/interns/:id/delete', requireAdmin, requireRole('owner'), internChanges, interns.deleteIntern);
router.post('/interns/:id', requireAdmin, requireRole('owner'), internChanges, interns.updateIntern);

// Ticket payouts and refunds: the owner only. Nothing here moves money; it records what was sent from Nomba.
router.get('/payouts', requireAdmin, requireRole('owner'), payouts.getPayouts);
router.get('/payouts/export', requireAdmin, requireRole('owner'), payouts.exportPayouts);
router.get('/ticket-refunds', requireAdmin, requireRole('owner'), payouts.listRefunds);
router.get('/ticket-refunds/export', requireAdmin, requireRole('owner'), payouts.exportRefunds);
router.post('/payouts', requireAdmin, requireRole('owner'), actions, afterChange, payouts.markPaid);
router.post('/payouts/:id/undo', requireAdmin, requireRole('owner'), actions, afterChange, payouts.undoPayout);
router.post('/bank-changes/:id', requireAdmin, requireRole('owner'), actions, afterChange, payouts.decideBankChange);
router.post('/ticket-refunds/:id/sent', requireAdmin, requireRole('owner'), actions, afterChange, payouts.markRefundSent);

// Payout reminders (Jan 2027), owners only
router.get('/payout-reminders', requireAdmin, requireRole('owner'), reminders.getReminders);
router.post('/payout-reminders/settings', requireAdmin, requireRole('owner'), actions, reminders.saveSetting);
router.post('/payout-reminders/send', requireAdmin, requireRole('owner'), actions, reminders.sendNow);

// Plan payments and free plans (Jan 2027), owners only
router.get('/payments', requireAdmin, requireRole('owner'), payments.listPayments);
router.get('/payments/export', requireAdmin, requireRole('owner'), payments.exportPayments);
router.post('/payments/:id/check', requireAdmin, requireRole('owner'), actions, afterChange, payments.checkPayment);
router.get('/plan-organisers', requireAdmin, requireRole('owner'), payments.findOrganisers);
router.post('/plans/give', requireAdmin, requireRole('owner'), actions, afterChange, payments.givePlan);

// Ticket orders (Jan 2027), owners only: they show buyers' names and emails
router.get('/ticket-orders', requireAdmin, requireRole('owner'), orders.listOrders);
router.get('/ticket-orders/export', requireAdmin, requireRole('owner'), orders.exportOrders);
router.get('/ticket-orders/:id', requireAdmin, requireRole('owner'), orders.getOrder);
router.post('/ticket-orders/:id/check', requireAdmin, requireRole('owner'), actions, afterChange, orders.checkOrder);
router.post('/ticket-orders/:id/resend', requireAdmin, requireRole('owner'), actions, orders.resendOrder);

// Personalized links (Jan 2027)
router.get('/links', requireAdmin, requireRole('viewer'), requireSection('links'), links.listLinks);
router.post('/links/:name/remove', requireAdmin, requireRole('owner'), actions, links.removeLink);

router.use((req, res) => res.status(404).json({ error: 'Not found' }));

module.exports = router;
