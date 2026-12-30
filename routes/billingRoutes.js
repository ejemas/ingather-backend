// Plans and payments (Dec 2026). See controllers/billingController.js.
const express = require('express');
const auth = require('../middleware/auth');
const createRateLimiter = require('../middleware/rateLimit');
const billingController = require('../controllers/billingController');

const router = express.Router();

const checkoutLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `billing-checkout:${req.churchId || req.ip}`,
  message: 'Too many payment attempts. Please wait a few minutes and try again.'
});
const readLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => `billing-read:${req.churchId || req.ip}`,
  message: 'Too many requests. Please wait a few minutes and try again.'
});
const webhookLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => `billing-webhook:${req.ip || 'unknown'}`,
  message: 'Too many requests.'
});

// Nomba tells Ingather about payments here (no sign-in).
router.post('/nomba/webhook', webhookLimiter, billingController.nombaWebhook);

router.get('/summary', auth, readLimiter, billingController.getSummary);
router.get('/events/:id', auth, readLimiter, billingController.getEventAllowance);
router.get('/hq-pages', auth, readLimiter, billingController.getHqPages);
router.post('/checkout', auth, checkoutLimiter, billingController.startCheckout);
router.get('/payments/:reference', auth, readLimiter, billingController.getPayment);

module.exports = router;
