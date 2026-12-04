const test = require('node:test');
const assert = require('node:assert/strict');
const { recordResidentDecline } = require('../src/residentDecline');

test('declines are deduplicated per resident, not per phone', () => {
  const call = { eligibleResidentIds: new Set(['one', 'two']) };
  assert.equal(recordResidentDecline(call, 'one'), false);
  assert.equal(recordResidentDecline(call, 'one'), false);
  assert.equal(recordResidentDecline(call, 'two'), true);
});

test('a late-joining resident is included in the recipient snapshot', () => {
  const call = { eligibleResidentIds: new Set(['one']) };
  assert.equal(recordResidentDecline(call, 'late'), false);
  assert.equal(recordResidentDecline(call, 'one'), true);
});