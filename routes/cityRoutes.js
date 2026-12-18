// Cities (Nov 2026): HQ accounts and their city accounts. See controllers/citiesController.js.
const express = require('express');
const auth = require('../middleware/auth');
const createRateLimiter = require('../middleware/rateLimit');
const citiesController = require('../controllers/citiesController');
const cityPickerController = require('../controllers/cityPickerController');
const cityExportController = require('../controllers/cityExportController');
const cityRsvpsController = require('../controllers/cityRsvpsController');

const router = express.Router();

const hqWriteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `cities-write:${req.churchId || req.ip}`,
  message: 'Too many changes in a short time. Please wait a few minutes and try again.'
});
const exportLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => `cities-export:${req.churchId || req.ip}`,
  message: 'Too many exports in a short time. Please wait a few minutes and try again.'
});
const listLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => `cities-rsvps:${req.churchId || req.ip}`,
  message: 'Too many searches in a short time. Please wait a few minutes and try again.'
});
const leadInviteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => `city-lead-invite:${req.ip || 'unknown'}`,
  message: 'Too many attempts. Please wait a few minutes and try again.'
});

// A new city lead opens the link in their invite email (no sign-in yet).
router.get('/lead-invite/:token', leadInviteLimiter, citiesController.getLeadInvite);
router.post('/lead-invite/:token/accept', leadInviteLimiter, citiesController.acceptLeadInvite);

// Any signed-in account.
router.get('/status', auth, citiesController.getStatus);
router.post('/join-invites/:inviteId/accept', auth, hqWriteLimiter, citiesController.acceptJoinInvite);
router.post('/join-invites/:inviteId/decline', auth, hqWriteLimiter, citiesController.declineJoinInvite);
router.post('/leave', auth, hqWriteLimiter, citiesController.leaveHq);

// HQ: City picker on one of its own RSVP pages (sends each guest to their city's RSVP page).
router.get('/picker/:preEventId', auth, cityPickerController.getSetup);
router.put('/picker/:preEventId', auth, hqWriteLimiter, cityPickerController.saveSetup);

// HQ: every city's RSVPs in one download (read-only).
router.get('/export', auth, exportLimiter, cityExportController.getExport);

// HQ: every city's RSVPs in one list on the Cities page, a page at a time (view-only).
router.get('/rsvps', auth, listLimiter, cityRsvpsController.listRsvps);

// HQ.
router.get('/', auth, citiesController.getOverview);
router.post('/', auth, hqWriteLimiter, citiesController.addCity);
router.delete('/invites/:inviteId', auth, hqWriteLimiter, citiesController.cancelJoinInvite);
router.put('/:id', auth, hqWriteLimiter, citiesController.renameCity);
router.delete('/:id', auth, hqWriteLimiter, citiesController.removeCity);
router.put('/:id/lead', auth, hqWriteLimiter, citiesController.replaceLead);
router.delete('/:id/lead', auth, hqWriteLimiter, citiesController.removeLead);
router.post('/:id/resend-invite', auth, hqWriteLimiter, citiesController.resendLeadInvite);
router.post('/:id/manage', auth, citiesController.manageCity);
router.get('/:id/activity', auth, citiesController.getActivity);

module.exports = router;
