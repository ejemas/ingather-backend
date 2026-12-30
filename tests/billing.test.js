const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { priceFor, PLAN_PRICES } = require('../utils/billingPlans');

test('plan prices are worked out on the server', () => {
  assert.equal(priceFor({ plan: 'single' }), 4999);
  assert.equal(priceFor({ plan: 'large' }), 9999);
  assert.equal(priceFor({ plan: 'recurring' }), 14999);
  assert.equal(priceFor({ plan: 'hq_monthly', cityCount: 5 }), 70000);
  assert.equal(
    priceFor({ plan: 'hq_event', items: [{ size: 'standard' }, { size: 'standard' }, { size: 'large' }] }),
    PLAN_PRICES.hqEventBase + 4000 + 4000 + 8000
  );
  assert.throws(() => priceFor({ plan: 'free-money' }), /valid plan/);
});

test('a webhook reference is found wherever Nomba puts it, and only ours', () => {
  const { _internals } = require('../controllers/billingController');
  const ref = _internals.newReference();
  assert.match(ref, /^ING-[23456789A-HJKMNP-Z]{12}$/);
  assert.equal(_internals.findReference({ data: { transaction: { narration: `Payment ${ref}` } } }), ref);
  assert.equal(_internals.findReference({ data: { order: { orderReference: ref } } }), ref);
  assert.equal(_internals.findReference({ data: { order: { orderReference: 'SOMEONE-ELSE' } } }), null);
});

test('webhook signatures are checked with the shared secret', () => {
  const nomba = require('../utils/nomba');
  const previous = process.env.NOMBA_WEBHOOK_SECRET;
  process.env.NOMBA_WEBHOOK_SECRET = 'unit-test-secret';
  try {
    const payload = {
      event_type: 'payment_success',
      requestId: 'req-1',
      data: { merchant: { userId: 'u', walletId: 'w' }, transaction: { transactionId: 't', type: 'online_checkout', time: '2026-12-23T10:00:00Z', responseCode: 'null' } }
    };
    const timestamp = '2026-12-23T10:00:01Z';
    const signature = crypto.createHmac('sha256', 'unit-test-secret')
      .update('payment_success:req-1:u:w:t:online_checkout:2026-12-23T10:00:00Z::2026-12-23T10:00:01Z')
      .digest('base64');
    assert.deepEqual(nomba.verifyWebhookSignature(payload, { 'nomba-signature': signature, 'nomba-timestamp': timestamp }), { checked: true, valid: true });
    assert.equal(nomba.verifyWebhookSignature(payload, { 'nomba-signature': signature, 'nomba-timestamp': 'other' }).valid, false);
    assert.equal(nomba.verifyWebhookSignature(payload, {}).valid, false);
  } finally {
    if (previous === undefined) delete process.env.NOMBA_WEBHOOK_SECRET;
    else process.env.NOMBA_WEBHOOK_SECRET = previous;
  }
});

test('plan limits: Single 1,000, Large 5,000, and events above 5,000 are asked to get in touch', () => {
  const { EVENT_PLAN_LIMITS, HQ_CITY_SIZES, organiserLimitMessage } = require('../utils/billingPlans');
  assert.deepEqual(EVENT_PLAN_LIMITS, { single: 1000, large: 5000 });
  assert.deepEqual(HQ_CITY_SIZES, { standard: 1000, large: 5000 });
  const at = (limit, label) => organiserLimitMessage({ allowance: { label }, limit, used: limit });
  assert.match(at(1000, 'Single event'), /Upgrade the event/);
  assert.match(at(5000, 'Large event'), /Contact us/);
});
