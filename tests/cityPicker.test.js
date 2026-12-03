const test = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/database');
const { getPublicCityPicker, isMissingSchema } = require('../utils/cityPicker');

const withQuery = async (fake, work) => {
  const original = pool.query;
  pool.query = fake;
  try {
    await work();
  } finally {
    pool.query = original;
  }
};

test('an invalid page id never queries and shows no picker', async () => {
  let called = false;
  await withQuery(async () => { called = true; return { rows: [] }; }, async () => {
    assert.equal(await getPublicCityPicker('abc'), null);
    assert.equal(await getPublicCityPicker(0), null);
    assert.equal(await getPublicCityPicker(-3), null);
  });
  assert.equal(called, false);
});

test('a page without the picker shows its normal form', async () => {
  await withQuery(async () => ({ rows: [] }), async () => {
    assert.equal(await getPublicCityPicker(12), null);
  });
});

test('the picker lists each city with its RSVP page link', async () => {
  await withQuery(async (sql, params) => {
    assert.deepEqual(params, [12]);
    return { rows: [{ city_name: 'Oyo', slug: 'hangout-oyo' }, { city_name: 'Warri', slug: 'hangout-warri' }] };
  }, async () => {
    assert.deepEqual(await getPublicCityPicker('12'), {
      options: [{ cityName: 'Oyo', slug: 'hangout-oyo' }, { cityName: 'Warri', slug: 'hangout-warri' }]
    });
  });
});

test('before the database update, or on any error, the page still loads without a picker', async () => {
  for (const code of ['42P01', '42703', 'ECONNRESET']) {
    await withQuery(async () => { throw Object.assign(new Error('boom'), { code }); }, async () => {
      const original = console.error;
      console.error = () => {};
      try {
        assert.equal(await getPublicCityPicker(12), null);
      } finally {
        console.error = original;
      }
    });
  }
  assert.equal(isMissingSchema({ code: '42P01' }), true);
  assert.equal(isMissingSchema({ code: '23505' }), false);
});
