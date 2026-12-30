// Ticket sales (Dec 2026). See controllers/ticketController.js.
const express = require('express');
const { param } = require('express-validator');
const auth = require('../middleware/auth');
const validate = require('../middleware/validation');
const createRateLimiter = require('../middleware/rateLimit');
const tickets = require('../controllers/ticketController');

const router = express.Router();
const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'unknown';

// Many guests share one network (a campus, a church, a phone company), so these are roomy.
const orderLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => `ticket-order:${String(req.params.slug || '').slice(0, 200)}:ip:${ipOf(req)}`,
  message: 'Too many orders from this network. Please wait a few minutes and try again.'
});
const statusLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 600,
  keyGenerator: (req) => `ticket-status:ip:${ipOf(req)}`,
  message: 'Too many requests. Please wait a few minutes and try again.'
});
const organiserLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 400,
  keyGenerator: (req) => `ticket-organiser:${req.churchId || ipOf(req)}`,
  message: 'Too many requests. Please wait a few minutes and try again.'
});
const bankLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `ticket-bank:${req.churchId || ipOf(req)}`,
  message: 'Too many tries. Please wait a few minutes and try again.'
});
const eventId = [param('id').isInt().withMessage('Invalid pre-event ID'), validate];

router.get('/public/orders/:reference', statusLimiter, tickets.getOrder);
router.post('/public/:slug/orders', orderLimiter, tickets.createOrder);

router.get('/status', auth, organiserLimiter, tickets.getStatus);
router.get('/banks', auth, organiserLimiter, tickets.getBanks);
router.post('/bank/lookup', auth, bankLimiter, tickets.lookupBank);
router.put('/bank', auth, bankLimiter, tickets.saveBank);
router.delete('/bank/change', auth, bankLimiter, tickets.cancelBankChange);
router.get('/events/:id', auth, organiserLimiter, eventId, tickets.getSetup);
router.put('/events/:id/settings', auth, organiserLimiter, eventId, tickets.updateSettings);
router.get('/events/:id/sales', auth, organiserLimiter, eventId, tickets.getSales);
router.get('/events/:id/refunds', auth, organiserLimiter, eventId, tickets.getRefunds);
router.post('/events/:id/refunds', auth, bankLimiter, eventId, tickets.refundTickets);

module.exports = router;
