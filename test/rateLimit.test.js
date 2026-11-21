const test = require('node:test');
const assert = require('node:assert/strict');

const signalingRateLimit = require('../src/rateLimit');
const portalRateLimit = require('../lambda/rateLimit');

const ENV_KEYS = ['EC2_RATE_LIMIT_PROVISIONING_MAX', 'EC2_RATE_LIMIT_DOOR_CODE_MAX'];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

test.afterEach(() => {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
  signalingRateLimit.resetRateLimitState();
});

test('signaling server client IP is the entry appended by the load balancer', () => {
  const { getClientIp } = signalingRateLimit;

  assert.equal(getClientIp({ headers: { 'x-forwarded-for': '10.9.9.9, 203.0.113.9' } }), '203.0.113.9');
  assert.equal(getClientIp({ headers: { 'x-forwarded-for': '203.0.113.9' } }), '203.0.113.9');
  assert.equal(getClientIp({ headers: {}, socket: { remoteAddress: '10.0.0.5' } }), '10.0.0.5');
  assert.equal(getClientIp({ headers: {} }), 'unknown');
});

test('forging the X-Forwarded-For prefix does not evade the provisioning limit', () => {
  process.env.EC2_RATE_LIMIT_PROVISIONING_MAX = '2';
  signalingRateLimit.resetRateLimitState();

  const attempt = (forgedPrefix, realIp = '203.0.113.9') => signalingRateLimit.checkHttpRateLimit(
    { method: 'POST', headers: { 'x-forwarded-for': `${forgedPrefix}, ${realIp}` } },
    '/api/devices/provision'
  );

  assert.equal(attempt('10.0.0.1').limited, false);
  assert.equal(attempt('10.0.0.2').limited, false);
  assert.equal(attempt('10.0.0.3').limited, true);
  assert.equal(attempt('10.0.0.1', '198.51.100.7').limited, false);
});

test('door-code verification is rate limited per client', () => {
  process.env.EC2_RATE_LIMIT_DOOR_CODE_MAX = '2';
  signalingRateLimit.resetRateLimitState();

  const attempt = () => signalingRateLimit.checkHttpRateLimit(
    { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.20' } },
    '/api/intercom/verify-door-code'
  );

  assert.equal(attempt().limited, false);
  assert.equal(attempt().limited, false);
  const third = attempt();
  assert.equal(third.limited, true);
  assert.equal(third.limit, 2);
});

test('portal client IP ignores forged X-Forwarded-For entries', () => {
  const { getClientIp } = portalRateLimit;
  const event = (forwardedFor, sourceIp) => ({
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    requestContext: { http: { sourceIp } },
  });

  // viewer -> CloudFront -> API Gateway, with API Gateway appending its peer
  assert.equal(getClientIp(event('10.9.9.9, 203.0.113.9, 130.176.0.1', '130.176.0.1')), '203.0.113.9');
  // same path if API Gateway does not append its peer
  assert.equal(getClientIp(event('10.9.9.9, 203.0.113.9', '130.176.0.1')), '203.0.113.9');
  // only the gateway-appended peer is present
  assert.equal(getClientIp(event('203.0.113.9', '203.0.113.9')), '203.0.113.9');
  assert.equal(getClientIp(event(undefined, '203.0.113.9')), '203.0.113.9');
  assert.equal(getClientIp({}), 'unknown');
});
