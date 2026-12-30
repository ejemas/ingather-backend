const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanName, linkUrl, nameProblem } = require('../utils/eventLinks');

test('personalized link names: letters, numbers and single dashes, 3 to 40 characters', () => {
  for (const name of ['lagos-youth-summit', 'abc', 'summit2027', 'a'.repeat(40)]) assert.equal(nameProblem(name), null, name);
  for (const name of ['', 'ab', 'a'.repeat(41), '-abc', 'abc-', 'a--b', 'a b c', 'a/b/c', 'café', 'a.b.c', 'a_b_c']) assert.ok(nameProblem(name), name);
});

test("Ingather's own pages and look-alike names can't be taken", () => {
  for (const name of ['login', 'register', 'discover', 'pricing', 'admin', 'rsvp', 'pre-events', 'static', 'ingather', 'ingather-support']) {
    assert.match(nameProblem(name), /Ingather uses this name/, name);
  }
});

test('names are tidied and make the public address', () => {
  assert.equal(cleanName('  Lagos-Summit '), 'lagos-summit');
  assert.equal(linkUrl('lagos-summit'), 'https://ingather.app/lagos-summit');
});
