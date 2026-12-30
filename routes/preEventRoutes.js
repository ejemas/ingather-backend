const express = require('express');
const { body, param } = require('express-validator');
const preEventController = require('../controllers/preEventController');
const attendeeFlyerController = require('../controllers/attendeeFlyerController');
const eventLinkController = require('../controllers/eventLinkController');
const auth = require('../middleware/auth');
const validate = require('../middleware/validation');
const createRateLimiter = require('../middleware/rateLimit');

const router = express.Router();

const preEventValidators = [
  body('title').notEmpty().withMessage('Event name is required'),
  body('eventDate').notEmpty().withMessage('Event date and time is required'),
  body('description').optional({ nullable: true }).isString().withMessage('Description must be text'),
  body('venueName').optional({ nullable: true }).isString().withMessage('Venue name must be text'),
  body('city').optional({ nullable: true }).isString().withMessage('City must be text'),
  body('programId').optional({ nullable: true, checkFalsy: true }).isInt().withMessage('Linked program must be a valid program'),
  body('rsvpFields').optional().isObject().withMessage('RSVP fields must be an object'),
  body('rsvpFieldConfig').optional().isObject().withMessage('RSVP field config must be an object'),
  body('discoverEnabled').optional().isBoolean().withMessage('Discover visibility must be true or false'),
  body('virtualAttendanceEnabled').optional().isBoolean().withMessage('Virtual attendance tracking must be true or false'),
  body('isRsvpActive').optional().isBoolean().withMessage('RSVP active value must be true or false')
];

router.get('/discover', preEventController.getDiscoverPreEvents);

// A guest opening their own RSVP pass from their email. Limited per IP so codes can't be guessed.
const passLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `rsvp-pass:ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
  message: 'Too many tries. Please wait a few minutes and open your pass again.'
});
router.get(
  '/pass/:token',
  passLimiter,
  [param('token').isLength({ min: 6, max: 200 }).withMessage('This pass link is not valid.'), validate],
  preEventController.getPublicRsvpPass
);

router.get(
  '/public/:slug',
  [param('slug').isLength({ min: 3 }).withMessage('Invalid RSVP link'), validate],
  preEventController.getPublicPreEvent
);

// Public RSVP form (security update, Nov 2026). Generous enough for a church on one Wi-Fi network,
// tight enough to stop a script: 40 RSVPs per network per event every 10 minutes, 60 across all events.
// Each event also has an hourly cap, checked in the controller (RSVP_EVENT_HOURLY_CAP).
const rsvpPositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const rsvpClientIp = (req) => req.ip || req.socket?.remoteAddress || 'unknown';
const RSVP_TOO_FAST = 'Too many RSVPs from this network. Please wait a few minutes and try again.';
const publicRsvpEventLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: rsvpPositiveInt(process.env.RSVP_NETWORK_EVENT_LIMIT, 40),
  keyGenerator: (req) => `rsvp-submit:event:${String(req.params.slug || '').slice(0, 200)}:ip:${rsvpClientIp(req)}`,
  message: RSVP_TOO_FAST
});
const publicRsvpNetworkLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: rsvpPositiveInt(process.env.RSVP_NETWORK_LIMIT, 60),
  keyGenerator: (req) => `rsvp-submit:ip:${rsvpClientIp(req)}`,
  message: RSVP_TOO_FAST
});

router.post(
  '/public/:slug/rsvps',
  publicRsvpEventLimiter,
  publicRsvpNetworkLimiter,
  [
    param('slug').isLength({ min: 3 }).withMessage('Invalid RSVP link'),
    body('formData').optional().isObject().withMessage('RSVP form data must be an object'),
    validate
  ],
  preEventController.submitPublicRsvp
);

// "I'll be attending" flyers (Dec 2026). The count carries no guest details.
const flyerMadeLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 120,
  keyGenerator: (req) => `flyer-made:${String(req.params.slug || '').slice(0, 200)}:ip:${rsvpClientIp(req)}`,
  message: 'Too many tries. Please wait a few minutes.'
});
router.post('/public/:slug/flyer/made', flyerMadeLimiter, attendeeFlyerController.countMade);
router.get('/:id/flyer', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), validate], attendeeFlyerController.getFlyer);
router.put('/:id/flyer', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), validate], attendeeFlyerController.saveFlyer);

// Personalized links (Jan 2027): ingather.app/<name>.
const linkCheckLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => `link-check:${req.churchId}`,
  message: 'Too many tries. Please wait a few minutes.'
});
const linkIdParam = [param('id').isInt().withMessage('Invalid pre-event ID'), validate];
router.get('/link/:name', eventLinkController.openLink);
router.get('/:id/link', auth, linkIdParam, eventLinkController.getLink);
router.get('/:id/link/check', auth, linkCheckLimiter, linkIdParam, eventLinkController.checkLink);
router.put('/:id/link', auth, linkCheckLimiter, linkIdParam, eventLinkController.saveLink);

router.post('/', auth, preEventValidators, validate, preEventController.createPreEvent);
router.get('/', auth, preEventController.getPreEvents);
router.get('/qr-email-quota', auth, preEventController.getQrEmailQuota);

router.get(
  '/:id',
  auth,
  [param('id').isInt().withMessage('Invalid pre-event ID'), validate],
  preEventController.getPreEventById
);

router.post(
  '/:id/rsvps/import',
  auth,
  [
    param('id').isInt().withMessage('Invalid pre-event ID'),
    body('rows')
      .isArray({ min: 1, max: 5000 })
      .withMessage('Import between 1 and 5,000 attendee rows'),
    validate
  ],
  preEventController.importPreEventRsvps
);

router.post(
  '/:id/rsvps/send-imported-qr-batch',
  auth,
  [
    param('id').isInt().withMessage('Invalid pre-event ID'),
    validate
  ],
  preEventController.sendImportedRsvpQrBatch
);

router.post(
  '/:id/rsvps/:rsvpId/resend-qr',
  auth,
  [
    param('id').isInt().withMessage('Invalid pre-event ID'),
    param('rsvpId').isInt().withMessage('Invalid RSVP ID'),
    validate
  ],
  preEventController.resendRsvpQrEmail
);

// Ticket types (Regular, VIP, Front Row ...), set by the organiser.
const tierIdParam = param('tierId').matches(/^[a-f0-9]{8}$/).withMessage('Invalid ticket type');
router.get('/:id/ticket-tiers', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), validate], preEventController.getTicketTiers);
router.post('/:id/ticket-tiers', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), validate], preEventController.createTicketTier);
router.put('/:id/ticket-tiers/order', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), validate], preEventController.reorderTicketTiers);
// PUT, not PATCH: the API's CORS settings allow GET, POST, PUT and DELETE only.
router.put('/:id/ticket-tiers/:tierId', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), tierIdParam, validate], preEventController.updateTicketTier);
router.delete('/:id/ticket-tiers/:tierId', auth, [param('id').isInt().withMessage('Invalid pre-event ID'), tierIdParam, validate], preEventController.deleteTicketTier);
router.put(
  '/:id/rsvps/:rsvpId/ticket-tier',
  auth,
  [param('id').isInt().withMessage('Invalid pre-event ID'), param('rsvpId').isInt().withMessage('Invalid RSVP ID'), validate],
  preEventController.setRsvpTicketTier
);

router.post(
  '/:id/rsvps/manual',
  auth,
  [
    param('id').isInt().withMessage('Invalid pre-event ID'),
    body('formData').optional().isObject().withMessage('RSVP form data must be an object'),
    body('sendQrEmail').optional().isBoolean().withMessage('Send QR email must be true or false'),
    validate
  ],
  preEventController.createManualRsvp
);

router.put(
  '/:id',
  auth,
  [
    param('id').isInt().withMessage('Invalid pre-event ID'),
    ...preEventValidators,
    validate
  ],
  preEventController.updatePreEvent
);

router.delete(
  '/:id',
  auth,
  [param('id').isInt().withMessage('Invalid pre-event ID'), validate],
  preEventController.deletePreEvent
);

module.exports = router;
