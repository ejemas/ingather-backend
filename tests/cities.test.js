const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanCityName,
  validateCityName,
  cityPublicName,
  isValidEmail,
  noLeadEmail,
  isNoLeadEmail,
  hashInviteToken,
  newInviteToken,
  isCityPassAllowed,
  describeCityAction,
  todayInLagos,
  CITY_NAME_MAX
} = require('../utils/cities');

test('city names are cleaned and checked', () => {
  assert.equal(cleanCityName('  Port   Harcourt\n'), 'Port Harcourt');
  assert.equal(validateCityName(' Warri '), 'Warri');
  assert.throws(() => validateCityName('W'), (e) => e.statusCode === 400);
  assert.throws(() => validateCityName('x'.repeat(CITY_NAME_MAX + 1)), (e) => e.statusCode === 400);
});

test('the public name joins HQ and city', () => {
  assert.equal(cityPublicName('Tribe by 360', 'Warri'), 'Tribe by 360 · Warri');
  assert.ok(cityPublicName('x'.repeat(300), 'Warri').length <= 255);
});

test('emails and no-lead placeholders', () => {
  assert.equal(isValidEmail('lead@tribe.org'), true);
  assert.equal(isValidEmail('not an email'), false);
  assert.equal(isValidEmail('a@b@c.com'), false);
  const placeholder = noLeadEmail(12);
  assert.equal(isNoLeadEmail(placeholder), true);
  assert.equal(isValidEmail(placeholder), true);
  assert.equal(isNoLeadEmail('lead@tribe.org'), false);
});

test('invite tokens are long, random and stored only as a hash', () => {
  const a = newInviteToken();
  const b = newInviteToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 40);
  assert.match(hashInviteToken(a), /^[a-f0-9]{64}$/);
  assert.notEqual(hashInviteToken(a), a);
});

test('a city pass only works for events, RSVP pages and check-in', () => {
  assert.equal(isCityPassAllowed('GET', '/api/programs', '/1'), true);
  assert.equal(isCityPassAllowed('POST', '/api/pre-events', '/'), true);
  assert.equal(isCityPassAllowed('GET', '/api/scan', '/program/1/scans'), true);
  assert.equal(isCityPassAllowed('POST', '/api/scan', '/program/1'), false);
  assert.equal(isCityPassAllowed('GET', '/api/auth', '/me'), true);
  assert.equal(isCityPassAllowed('PUT', '/api/auth', '/update'), false);
  assert.equal(isCityPassAllowed('PUT', '/api/auth', '/change-password'), false);
  assert.equal(isCityPassAllowed('GET', '/api/help', '/tickets'), false);
  assert.equal(isCityPassAllowed('GET', '/api/notifications', '/'), false);
  assert.equal(isCityPassAllowed('GET', '/api/cities', '/'), false);
  assert.equal(isCityPassAllowed('POST', '/api/cities', '/2/manage'), false);
});

test('HQ changes are described in plain words', () => {
  assert.equal(describeCityAction('POST', '/api/pre-events', '/'), 'Created an RSVP page');
  assert.equal(describeCityAction('PUT', '/api/pre-events', '/12'), 'Edited an RSVP page');
  assert.equal(describeCityAction('POST', '/api/pre-events', '/12/rsvps/import'), 'Uploaded guests');
  assert.equal(describeCityAction('POST', '/api/programs', '/4/rsvp-qr-checkin'), 'Checked in a guest');
  assert.equal(describeCityAction('DELETE', '/api/programs', '/4'), 'Deleted an event');
});

test('today is worked out in Lagos time', () => {
  assert.equal(todayInLagos(new Date('2026-11-30T23:30:00Z')), '2026-12-01');
  assert.equal(todayInLagos(new Date('2026-11-30T22:30:00Z')), '2026-11-30');
});
