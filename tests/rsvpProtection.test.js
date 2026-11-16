const test = require('node:test');
const assert = require('node:assert/strict');
const { containsWebLink } = require('../utils/rsvpProtection');
const { getClientIp } = require('../utils/clientIp');

test('names with web links are refused; ordinary names are not', () => {
  ['Claim your prize at bit.ly/x1', 'www.scam.com', 'http://x.y', 'Visit scam.com now', 'Win at prize.xyz/abc', 'HTTPS://EVIL.IO']
    .forEach((name) => assert.equal(containsWebLink(name), true, name));
  ['Adaeze Okafor', 'St. John Mark', 'J.Okafor', 'Mrs. Ade', 'Dr. Emeka O.', 'Mary-Jane', 'Chi.Chi', 'Ade Co.']
    .forEach((name) => assert.equal(containsWebLink(name), false, name));
});

test('the visitor IP comes from Cloudflare in production, never from X-Forwarded-For', () => {
  const before = { NODE_ENV: process.env.NODE_ENV, TRUST: process.env.TRUST_CF_CONNECTING_IP };
  const req = (headers) => ({ headers, ip: '10.0.0.1', socket: {} });
  try {
    delete process.env.TRUST_CF_CONNECTING_IP;
    process.env.NODE_ENV = 'production';
    assert.equal(getClientIp(req({ 'cf-connecting-ip': '197.210.1.10', 'x-forwarded-for': '1.2.3.4' })), '197.210.1.10');
    assert.equal(getClientIp(req({ 'cf-connecting-ip': 'not-an-ip' })), '10.0.0.1');
    assert.equal(getClientIp(req({ 'x-forwarded-for': '1.2.3.4' })), '10.0.0.1');
    process.env.NODE_ENV = 'development';
    assert.equal(getClientIp(req({ 'cf-connecting-ip': '197.210.1.10' })), '10.0.0.1');
    process.env.TRUST_CF_CONNECTING_IP = 'true';
    assert.equal(getClientIp(req({ 'cf-connecting-ip': '197.210.1.10' })), '197.210.1.10');
  } finally {
    if (before.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before.NODE_ENV;
    if (before.TRUST === undefined) delete process.env.TRUST_CF_CONNECTING_IP; else process.env.TRUST_CF_CONNECTING_IP = before.TRUST;
  }
});
