const test = require('node:test');
const assert = require('node:assert/strict');
const { ALPHABET, generateCertificateCode, normalizeCertificateCode, detectCertificateType } = require('../utils/certificateCode');
const { readInput, cleanDate } = require('../controllers/adminInternsController');

test('certificate IDs look like ING-XXXX-XXXX and use only easy-to-read characters', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) {
    const code = generateCertificateCode();
    assert.match(code, /^ING-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    for (const ch of code.replace(/^ING-|-/g, '')) assert.ok(ALPHABET.includes(ch));
    seen.add(code);
  }
  assert.equal(seen.size, 500);
});

test('typed IDs are tidied up, and anything that cannot be an ID is refused', () => {
  assert.equal(normalizeCertificateCode('ing-7kq4-x9m2'), 'ING-7KQ4-X9M2');
  assert.equal(normalizeCertificateCode(' ING 7KQ4 X9M2 '), 'ING-7KQ4-X9M2');
  assert.equal(normalizeCertificateCode('7KQ4X9M2'), 'ING-7KQ4-X9M2');
  assert.equal(normalizeCertificateCode('ING-7KQ4-X9M'), null);
  assert.equal(normalizeCertificateCode('ING-0KQ4-X9M2'), null); // 0 is never used
  assert.equal(normalizeCertificateCode("ING-7KQ4-X9M2' OR 1=1"), null);
  assert.equal(normalizeCertificateCode(''), null);
  assert.equal(normalizeCertificateCode(undefined), null);
});

test('certificate files are recognised by their first bytes, not their name', () => {
  assert.equal(detectCertificateType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(detectCertificateType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(detectCertificateType(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  assert.equal(detectCertificateType(Buffer.from('<html><script>')), null);
  assert.equal(detectCertificateType('not a buffer'), null);
});

test('intern details are checked before saving', () => {
  assert.deepEqual(readInput({ fullName: '  Ada   Obi ', role: 'Social Media Manager Intern', startDate: '2026-08-01', endDate: '2026-11-25' }), {
    fullName: 'Ada Obi', role: 'Social Media Manager Intern', startDate: '2026-08-01', endDate: '2026-11-25', issuedOn: null
  });
  assert.match(readInput({ fullName: 'A', role: 'Intern' }).error, /full name/);
  assert.match(readInput({ fullName: 'Ada Obi', role: '' }).error, /role/);
  assert.match(readInput({ fullName: 'Ada Obi', role: 'Intern', startDate: '2026-11-25', endDate: '2026-08-01' }).error, /before/);
  assert.match(readInput({ fullName: 'Ada Obi', role: 'Intern', endDate: '2026-02-30' }).error, /real date/);
  assert.equal(cleanDate(''), '');
  assert.equal(cleanDate('2026-13-01'), null);
  assert.equal(cleanDate('25/11/2026'), null);
});
