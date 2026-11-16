const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-admin-crypto';

const {
  base32Encode,
  base32Decode,
  totpAt,
  verifyTotp,
  findTotpDrift,
  encryptSecret,
  decryptSecret,
  generateBackupCode,
  hashBackupCode,
  formatSecretForPeople
} = require('../utils/adminCrypto');
const { cityFromLocation } = require('../controllers/adminOverviewController');

// RFC 6238 test secret: ASCII "12345678901234567890"
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('base32 round trip', () => {
  const bytes = Buffer.from('12345678901234567890');
  assert.equal(base32Encode(bytes), RFC_SECRET);
  assert.deepEqual(base32Decode(RFC_SECRET), bytes);
});

test('TOTP matches RFC 6238 test values (last 6 digits)', () => {
  assert.equal(totpAt(RFC_SECRET, Math.floor(59 / 30)), '287082');
  assert.equal(totpAt(RFC_SECRET, Math.floor(1111111109 / 30)), '081804');
  assert.equal(totpAt(RFC_SECRET, Math.floor(1234567890 / 30)), '005924');
});

test('verifyTotp accepts one step of clock drift and nothing more', () => {
  const now = 1234567890 * 1000;
  const counter = Math.floor(1234567890 / 30);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, counter), now), true);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, counter - 1), now), true);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, counter + 1), now), true);
  assert.equal(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, counter + 3), now), false);
  assert.equal(verifyTotp(RFC_SECRET, 'abcdef', now), false);
  assert.equal(verifyTotp(RFC_SECRET, '', now), false);
});

test('secret encryption round trip and tamper check', () => {
  const stored = encryptSecret(RFC_SECRET);
  assert.notEqual(stored, RFC_SECRET);
  assert.equal(decryptSecret(stored), RFC_SECRET);
  const parts = stored.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => decryptSecret(parts.join(':')));
});

test('backup codes are readable and hash the same with or without the dash', () => {
  const code = generateBackupCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(hashBackupCode(code), hashBackupCode(code.replace('-', '').toLowerCase()));
});

test('secret is shown in groups of four', () => {
  assert.equal(formatSecretForPeople('JBSWY3DPEHPK3PXP'), 'JBSW Y3DP EHPK 3PXP');
});

test('city is read from free-text locations', () => {
  assert.equal(cityFromLocation('Lekki, Lagos'), 'Lagos');
  assert.equal(cityFromLocation('Lagos, Nigeria'), 'Lagos');
  assert.equal(cityFromLocation('Wuse 2, Abuja FCT'), 'Abuja');
  assert.equal(cityFromLocation('Port Harcourt, Rivers State'), 'Port Harcourt');
  assert.equal(cityFromLocation('ibadan'), 'Ibadan');
  assert.equal(cityFromLocation('Lagos State'), 'Lagos');
  assert.equal(cityFromLocation('Ikeja, Lagos State'), 'Lagos');
  assert.equal(cityFromLocation('Gwarinpa, Abuja FCT'), 'Abuja');
  assert.equal(cityFromLocation('Ikorodu Road'), 'Ikorodu Road');
  assert.equal(cityFromLocation('Yaba, Lagos'), 'Lagos');
  assert.equal(cityFromLocation('Bodija, Ibadan'), 'Ibadan');
  assert.equal(cityFromLocation(''), null);
});

test('a code for the wrong time is spotted, so we can say the clock is off', () => {
  const now = 1234567890 * 1000;
  const counter = Math.floor(1234567890 / 30);
  assert.equal(findTotpDrift(RFC_SECRET, totpAt(RFC_SECRET, counter + 6), now), 6);
  assert.equal(findTotpDrift(RFC_SECRET, totpAt(RFC_SECRET, counter - 4), now), -4);
  assert.equal(findTotpDrift(RFC_SECRET, '000000', now), null);
});
