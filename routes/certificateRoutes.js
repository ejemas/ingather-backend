// Public certificate checks for the hidden page ingather.app/verify (no sign-in).
// Limited per connection, so nobody can try IDs one after another.
const express = require('express');
const createRateLimiter = require('../middleware/rateLimit');
const { verifyCertificate, certificateFile } = require('../controllers/certificateController');

const router = express.Router();

const ipOnly = (prefix) => (req) => `${prefix}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
const checks = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: ipOnly('cert-check'),
  message: 'Too many checks from here. Wait 15 minutes and try again.'
});
const files = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: ipOnly('cert-file'),
  message: 'Too many requests. Wait 15 minutes and try again.'
});

router.get('/:code', checks, verifyCertificate);
router.get('/:code/file', files, certificateFile);

module.exports = router;
