const test = require('node:test');
const assert = require('node:assert');
const { feeFor, priceTicket, mondayStart, nextMonday, finalPayoutDay, dueForEvent } = require('../utils/ticketSales');
const { sanitizeTiers, validateSaleInput } = require('../utils/ticketTiers');

test('ticket fee is 5% + N100, with no N100 up to N2,000', () => {
  assert.deepEqual([0, 100, 2000, 2001, 3500, 5000, 15000].map(feeFor), [0, 5, 100, 200, 275, 350, 850]);
  assert.deepEqual(priceTicket(5000, 'guest'), { price: 5000, fee: 350, guestPays: 5350, organiserGets: 5000 });
  assert.deepEqual(priceTicket(5000, 'organiser'), { price: 5000, fee: 350, guestPays: 5000, organiserGets: 4650 });
});

test('weeks start on Monday midnight, Nigeria time', () => {
  assert.equal(mondayStart(new Date('2027-01-03T22:59:59Z')).toISOString(), '2026-12-27T23:00:00.000Z'); // Sunday 11:59 PM
  assert.equal(mondayStart(new Date('2027-01-03T23:00:00Z')).toISOString(), '2027-01-03T23:00:00.000Z'); // Monday 12:00 AM
  assert.equal(nextMonday(new Date('2026-12-30T12:00:00Z')).toISOString(), '2027-01-03T23:00:00.000Z');
  assert.equal(finalPayoutDay('2027-02-13T08:00:00Z').toISOString(), '2027-02-14T23:00:00.000Z');
});

test('80% each week, the rest after the event, refunds taken off the next payout', () => {
  const salesBefore = new Date('2027-01-03T23:00:00Z');
  const ahead = '2027-02-13T08:00:00Z';
  assert.deepEqual(dueForEvent({ earned: 100000, paid: 0, eventDate: ahead, salesBefore }), { due: 80000, finished: false });
  assert.equal(dueForEvent({ earned: 150000, paid: 80000, eventDate: ahead, salesBefore }).due, 40000);
  assert.equal(dueForEvent({ earned: 60000, paid: 80000, eventDate: ahead, salesBefore }).due, -32000);
  assert.deepEqual(dueForEvent({ earned: 150000, paid: 120000, eventDate: '2027-01-02T08:00:00Z', salesBefore }), { due: 30000, finished: true });
});

test('ticket types without a price are stored exactly as before', () => {
  assert.deepEqual(sanitizeTiers([{ id: 'aaaaaaaa', name: 'VIP', color: 'gold', note: 'Gate B' }]), [{ id: 'aaaaaaaa', name: 'VIP', color: 'gold', note: 'Gate B' }]);
  assert.deepEqual(validateSaleInput({ name: 'VIP' }), {});
  assert.throws(() => validateSaleInput({ price: 50, quantity: 5 }), /lowest/);
  assert.throws(() => validateSaleInput({ price: 5000 }), /how many/);
  assert.equal(validateSaleInput({ price: 0, quantity: 5 }).price, 0);
});
