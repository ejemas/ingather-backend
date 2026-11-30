const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeTiers,
  resolveTicketTier,
  validateTierInput,
  mergeImportedTierNames,
  normalizeTierName,
  MAX_TIERS
} = require('../utils/ticketTiers');

test('sanitizeTiers copes with missing, bad and duplicate data', () => {
  assert.deepEqual(sanitizeTiers(null), []);
  assert.deepEqual(sanitizeTiers('not json'), []);
  const tiers = sanitizeTiers([
    { id: 'a1b2c3d4', name: '  VIP  ', color: 'gold', note: 'Gate B' },
    { id: 'zzzz', name: 'vip', color: 'blue' },
    { name: '', color: 'red' },
    { id: 'b1b2c3d4', name: 'Regular', color: 'not-a-colour' }
  ]);
  assert.equal(tiers.length, 2);
  assert.deepEqual(tiers[0], { id: 'a1b2c3d4', name: 'VIP', color: 'gold', note: 'Gate B' });
  assert.equal(tiers[1].name, 'Regular');
  assert.equal(tiers[1].color, 'grey');
});

test('resolveTicketTier matches without caring about capitals and keeps unknown types in grey', () => {
  const tiers = [{ id: 'a1b2c3d4', name: 'VIP', color: 'gold', note: 'Gate B' }];
  assert.equal(resolveTicketTier(tiers, ''), null);
  assert.equal(resolveTicketTier(tiers, null), null);
  const vip = resolveTicketTier(tiers, ' vip ');
  assert.equal(vip.name, 'VIP');
  assert.equal(vip.note, 'Gate B');
  assert.match(vip.bg, /^#[0-9A-F]{6}$/i);
  const gone = resolveTicketTier(tiers, 'Front Row');
  assert.equal(gone.name, 'Front Row');
  assert.equal(gone.color, 'grey');
  assert.equal(gone.note, '');
});

test('validateTierInput rejects empty, too long and duplicate names', () => {
  const existing = [{ id: 'a1b2c3d4', name: 'VIP', color: 'gold', note: '' }];
  assert.throws(() => validateTierInput({ name: '  ' }, existing), (e) => e.statusCode === 400);
  assert.throws(() => validateTierInput({ name: 'x'.repeat(61) }, existing), (e) => e.statusCode === 400);
  assert.throws(() => validateTierInput({ name: 'vip' }, existing), (e) => e.statusCode === 409);
  assert.throws(() => validateTierInput({ name: 'Ok', note: 'n'.repeat(141) }, existing), (e) => e.statusCode === 400);
  // Renaming a type to a different spelling of its own name is allowed.
  assert.equal(validateTierInput({ name: 'Vip' }, existing, 'a1b2c3d4').name, 'Vip');
  assert.equal(validateTierInput({ name: 'Front  Row', color: 'nope' }, existing).color, 'blue');
});

test('mergeImportedTierNames groups names and keeps existing types as they are', () => {
  const existing = [{ id: 'a1b2c3d4', name: 'VIP', color: 'gold', note: 'Gate B' }];
  const result = mergeImportedTierNames(existing, ['vip', 'Regular', ' regular ', '', 'Front Row']);
  assert.deepEqual(result.created, ['Regular', 'Front Row']);
  assert.equal(result.tiers.length, 3);
  assert.deepEqual(result.tiers[0], existing[0]);
  assert.equal(result.canonical('VIP'), 'VIP');
  assert.equal(result.canonical('REGULAR'), 'Regular');
  assert.equal(result.canonical(''), null);
});

test('mergeImportedTierNames refuses more than the maximum number of types', () => {
  const names = Array.from({ length: MAX_TIERS + 1 }, (_, i) => `Type ${i}`);
  assert.throws(() => mergeImportedTierNames([], names), (e) => e.statusCode === 400);
});

test('normalizeTierName strips control characters and extra spaces', () => {
  assert.equal(normalizeTierName('  Front\n\tRow  '), 'Front Row');
  assert.equal(normalizeTierName(undefined), '');
});
