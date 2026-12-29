const test = require('node:test');
const assert = require('node:assert/strict');
const { createOfflineMonitor } = require('../src/offlineMonitor');

function setup({ rows, thresholdMs = 5 * 60_000 }) {
  const calls = [];
  const posts = [];
  const intercoms = new Map();
  let clock = 0;
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('FROM intercoms i')) return { rows };
    return { rows: [] };
  };
  const monitor = createOfflineMonitor({
    query,
    intercoms,
    thresholdMs,
    webhookUrl: 'https://hooks.example/x',
    fetchImpl: async (url, init) => { posts.push(JSON.parse(init.body).text); return { ok: true }; },
    now: () => clock,
    logger: { warn() {}, error() {} },
  });
  return {
    monitor, calls, posts, intercoms,
    advance(ms) { clock += ms; },
    audits: () => calls.filter((c) => c.sql.startsWith('INSERT INTO audit_logs')).map((c) => c.params[0]),
  };
}

const row = { id: 'dev-1', name: 'FrontDoor', status: 'connected', building_id: 'b-1', building_name: 'BuildingOne' };

test('alerts once after the threshold and again when the intercom returns', async () => {
  const h = setup({ rows: [{ ...row }] });

  await h.monitor.sweep();
  assert.ok(h.calls.some((c) => c.sql.includes("status = 'disconnected'")), 'reconciles stale DB status');
  h.advance(4 * 60_000);
  await h.monitor.sweep();
  assert.deepEqual(h.audits(), []);

  h.advance(60_000);
  await h.monitor.sweep();
  h.advance(60_000);
  await h.monitor.sweep();
  assert.deepEqual(h.audits(), ['intercom-offline']);
  assert.match(h.posts[0], /BuildingOne \/ FrontDoor has been offline for 5 min/);

  h.intercoms.set('dev-1', { ws: { readyState: 1 }, buildingId: 'b-1' });
  await h.monitor.sweep();
  assert.deepEqual(h.audits(), ['intercom-offline', 'intercom-online']);
  assert.match(h.posts[1], /back online after 6 min/);
});

test('a short disconnect below the threshold raises no alert', async () => {
  const h = setup({ rows: [{ ...row }] });
  await h.monitor.sweep();
  h.advance(2 * 60_000);
  h.intercoms.set('dev-1', { ws: { readyState: 1 }, buildingId: 'b-1' });
  await h.monitor.sweep();
  assert.deepEqual(h.audits(), []);
  assert.equal(h.posts.length, 0);
  assert.equal(h.monitor.outages.size, 0);
});
