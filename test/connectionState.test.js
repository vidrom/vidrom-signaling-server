const test = require('node:test');
const assert = require('node:assert/strict');

const { FakeWebSocket } = require('./wsTestHarness');
const connectionState = require('../src/connectionState');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('pending ring expiry tells the intercom and ringing home clients the ring is over', async () => {
  const intercomWs = new FakeWebSocket('intercom');
  const homeWs = new FakeWebSocket('home');
  connectionState.addIntercom('intercom-a', 'building-a', intercomWs);
  connectionState.addHomeClient('apt-a', 'connection-a', homeWs, 'building-a', 'user-a');
  connectionState.activeCall.start('intercom-a', 'apt-a', 'call', 'call-a');

  const expiredCallIds = [];
  connectionState.setPendingRing('apt-a', 'intercom-a', 5, (call) => expiredCallIds.push(call.callId));
  await wait(40);

  assert.deepEqual(expiredCallIds, ['call-a']);
  assert.equal(connectionState.activeCall.get('intercom-a'), null);
  assert.equal(connectionState.isPendingRing('apt-a'), false);
  assert.deepEqual(intercomWs.sentMessages, [
    { type: 'apartment-unavailable', reason: 'no-answer', apartmentId: 'apt-a', callId: 'call-a' },
  ]);
  assert.deepEqual(homeWs.sentMessages, [
    { type: 'hangup', reason: 'unanswered', callId: 'call-a' },
  ]);

  connectionState.removeIntercom('intercom-a');
  connectionState.removeHomeClient('apt-a', 'connection-a');
});

test('pending ring expiry stays silent once the call has been accepted', async () => {
  const intercomWs = new FakeWebSocket('intercom');
  const homeWs = new FakeWebSocket('home');
  connectionState.addIntercom('intercom-b', 'building-b', intercomWs);
  connectionState.addHomeClient('apt-b', 'connection-b', homeWs, 'building-b', 'user-b');
  connectionState.activeCall.start('intercom-b', 'apt-b', 'call', 'call-b');
  connectionState.activeCall.accept('intercom-b', 'connection-b', homeWs);

  let expiredCallbackRan = false;
  connectionState.setPendingRing('apt-b', 'intercom-b', 5, () => { expiredCallbackRan = true; });
  await wait(40);

  assert.equal(expiredCallbackRan, false);
  assert.equal(connectionState.activeCall.get('intercom-b').callId, 'call-b');
  assert.deepEqual(intercomWs.sentMessages, []);
  assert.deepEqual(homeWs.sentMessages, []);

  connectionState.activeCall.clear('intercom-b');
  connectionState.removeIntercom('intercom-b');
  connectionState.removeHomeClient('apt-b', 'connection-b');
});
