const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { requireWithMocks } = require('./wsTestHarness');

// Fake APNs: each environment accepts only the tokens listed for it.
function loadApns({ accepted, fallback = 'true', failure = 'BadDeviceToken' }) {
  const sends = [];
  class Provider {
    constructor({ production }) {
      this.env = production ? 'production' : 'sandbox';
    }
    async send(_notification, token) {
      sends.push(`${this.env}:${token}`);
      return accepted[this.env].includes(token)
        ? { sent: [{ device: token }], failed: [] }
        : { sent: [], failed: [{ device: token, response: { reason: failure } }] };
    }
  }
  const env = {
    APN_KEY_ID: 'K', APN_TEAM_ID: 'T', APN_KEY_PATH: '/tmp/k.p8',
    APN_BUNDLE_ID: 'com.example', APN_PRODUCTION: 'true', APN_ENVIRONMENT_FALLBACK: fallback,
  };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const apns = requireWithMocks(path.join(__dirname, '../src/apnsService.js'), {
      '@parse/node-apn': { Provider, Notification: class {} },
      fs: { ...fs, existsSync: () => true },
    });
    const log = console.log;
    console.log = () => {};
    try { apns.initAPNs(); } finally { console.log = log; }
    return { apns, sends };
  } finally {
    process.env = saved;
  }
}

test('sandbox token is retried via sandbox and remembered', async () => {
  const { apns, sends } = loadApns({ accepted: { production: [], sandbox: ['dev'] } });

  assert.deepEqual(await apns.sendVoipPush('dev', 'Intercom'), { success: true });
  assert.deepEqual(await apns.sendVoipPush('dev', 'Intercom'), { success: true });
  assert.deepEqual(sends, ['production:dev', 'sandbox:dev', 'sandbox:dev']);
});

test('environment-restricted APNs key is retried through the other environment', async () => {
  const { apns, sends } = loadApns({
    accepted: { production: [], sandbox: ['dev'] },
    failure: 'BadEnvironmentKeyInToken',
  });

  assert.deepEqual(await apns.sendVoipPush('dev', 'Intercom'), { success: true });
  assert.deepEqual(sends, ['production:dev', 'sandbox:dev']);
});

test('token rejected by both environments keeps the original reason', async () => {
  const { apns, sends } = loadApns({ accepted: { production: [], sandbox: [] } });

  assert.deepEqual(await apns.sendVoipPush('dead', 'Intercom'), { success: false, reason: 'BadDeviceToken' });
  assert.deepEqual(sends, ['production:dead', 'sandbox:dead']);
});

test('other failures and disabled fallback do not retry', async () => {
  const unregistered = loadApns({ accepted: { production: [], sandbox: ['t'] }, failure: 'Unregistered' });
  assert.deepEqual(await unregistered.apns.sendVoipPush('t', 'Intercom'), { success: false, reason: 'Unregistered' });
  assert.deepEqual(unregistered.sends, ['production:t']);

  const disabled = loadApns({ accepted: { production: [], sandbox: ['dev'] }, fallback: 'false' });
  assert.deepEqual(await disabled.apns.sendVoipPush('dev', 'Intercom'), { success: false, reason: 'BadDeviceToken' });
  assert.deepEqual(disabled.sends, ['production:dev']);
});
