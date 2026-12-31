const test = require('node:test');
const assert = require('node:assert');
const { dueKinds, fridaySend } = require('../utils/payoutReminders');
const { dueForEvent } = require('../utils/ticketSales');
const { csvCell } = require('../utils/adminCsv');

// Nigeria is UTC+1, so 10:00 in Lagos is 09:00Z.
test('Friday reminders start at 10 AM in Nigeria', () => {
  assert.deepEqual(dueKinds(new Date('2027-01-08T08:59:00Z')), []);
  assert.deepEqual(dueKinds(new Date('2027-01-08T09:00:00Z')), ['coming', 'no_bank', 'event_close']);
});

test('the owners are reminded on Monday from 8 AM', () => {
  assert.deepEqual(dueKinds(new Date('2027-01-04T06:59:00Z')), []);
  assert.deepEqual(dueKinds(new Date('2027-01-04T07:00:00Z')), ['owner']);
  assert.deepEqual(dueKinds(new Date('2027-01-05T07:00:00Z')), []);
});

test('nothing goes out from 8 PM', () => {
  assert.deepEqual(dueKinds(new Date('2027-01-08T19:00:00Z')), []);
});

test('the next Friday reminder is 3 days before payday', () => {
  const early = fridaySend(new Date('2027-01-06T12:00:00Z'));
  assert.equal(early.at.toISOString(), '2027-01-08T09:00:00.000Z');
  assert.equal(early.passed, false);
  assert.equal(fridaySend(new Date('2027-01-09T12:00:00Z')).passed, true);
});

test('80% is paid before the event and the rest after it', () => {
  const salesBefore = new Date('2027-01-03T23:00:00Z');
  assert.equal(dueForEvent({ earned: 440000, paid: 0, eventDate: '2027-02-13T09:00:00Z', salesBefore }).due, 352000);
  assert.equal(dueForEvent({ earned: 376000, paid: 225600, eventDate: '2027-01-02T18:00:00Z', salesBefore }).due, 150400);
});

test('spreadsheet files never start a cell with a formula', () => {
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('Lagos, "VIP"'), '"Lagos, ""VIP"""');
  assert.equal(csvCell(-5), '-5');
});
