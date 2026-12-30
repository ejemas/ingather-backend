const test = require('node:test');
const assert = require('node:assert/strict');

test('flyer positions stay inside the design and colours are checked', () => {
  const { cleanConfig } = require('../controllers/attendeeFlyerController')._internals;
  const c = cleanConfig({
    photo: { x: 0.9, y: -3, w: 0.5, h: 'abc', shape: 'star', behind: 'yes' },
    name: { x: 0.1, y: 0.99, w: 9, h: 0.1, textColor: 'red;}', barColor: '#ffe2b8' }
  });
  for (const box of [c.photo, c.name]) {
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= 1.00001 && box.y + box.h <= 1.00001);
  }
  assert.equal(c.photo.shape, 'rounded');
  assert.equal(c.photo.behind, false);
  assert.equal(c.name.textColor, '#111111');
  assert.equal(c.name.barColor, '#FFE2B8');
  assert.equal(c.size, null);
  assert.deepEqual(cleanConfig({ size: { w: 2160, h: '2700' } }).size, { w: 2160, h: 2700 });
  assert.equal(cleanConfig({ size: { w: 5, h: 'x' } }).size, null);
  assert.equal(cleanConfig({ name: { barColor: null } }).name.barColor, null);
});
