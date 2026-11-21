const test = require('node:test');
const assert = require('node:assert/strict');

const { requireWithMocks } = require('./wsTestHarness');

function createQueryRecorder(handler) {
  const queryCalls = [];
  async function query(sql, params = []) {
    queryCalls.push({ sql, params });
    return handler(sql, params);
  }
  return { query, queryCalls };
}

function loadManagementRoutes(query) {
  return requireWithMocks('../lambda/managementRoutes', { './db': { query } });
}

function loadAdminRoutes(query) {
  return requireWithMocks('../lambda/adminRoutes', {
    './db': { query },
    './knowledgeBase': {},
    './whatsappInbox': { async listWhatsAppMessages() { return []; } },
  });
}

test('management revoke marks the intercom revoked so it cannot register again', async () => {
  const { query, queryCalls } = createQueryRecorder((sql) => {
    if (sql.includes('SELECT building_id FROM intercoms')) return { rows: [{ building_id: 'building-1' }] };
    return { rows: [] };
  });

  const result = await loadManagementRoutes(query).revokeDevice(['building-1'], 'intercom-1');

  assert.deepEqual(result, { success: true });
  const update = queryCalls.find(({ sql }) => sql.startsWith('UPDATE intercoms'));
  assert.ok(update, 'revoke should update the intercom row');
  assert.match(update.sql, /provisioning_status = 'revoked'/);
  assert.deepEqual(update.params, ['intercom-1']);
});

test('management revoke is refused for an intercom outside the assigned buildings', async () => {
  const { query, queryCalls } = createQueryRecorder((sql) => {
    if (sql.includes('SELECT building_id FROM intercoms')) return { rows: [{ building_id: 'building-2' }] };
    return { rows: [] };
  });

  const result = await loadManagementRoutes(query).revokeDevice(['building-1'], 'intercom-9');

  assert.equal(result.status, 403);
  assert.equal(queryCalls.some(({ sql }) => sql.startsWith('UPDATE intercoms')), false);
});

test('management resident removal also deletes that resident\'s push tokens for the apartment', async () => {
  const { query, queryCalls } = createQueryRecorder((sql) => {
    if (sql.includes('SELECT building_id FROM apartments')) return { rows: [{ building_id: 'building-1' }] };
    if (sql.includes('DELETE FROM apartment_residents')) return { rows: [{ apartment_id: 'apt-1' }] };
    return { rows: [] };
  });

  const result = await loadManagementRoutes(query).removeResident(['building-1'], 'apt-1', 'user-1');

  assert.deepEqual(result, { success: true });
  const tokenDelete = queryCalls.find(({ sql }) => sql.includes('DELETE FROM device_tokens'));
  assert.ok(tokenDelete, 'push tokens should be deleted');
  assert.deepEqual(tokenDelete.params, ['apt-1', 'user-1']);
});

test('management resident removal leaves push tokens alone when nothing was removed', async () => {
  const { query, queryCalls } = createQueryRecorder((sql) => {
    if (sql.includes('SELECT building_id FROM apartments')) return { rows: [{ building_id: 'building-1' }] };
    return { rows: [] };
  });

  const result = await loadManagementRoutes(query).removeResident(['building-1'], 'apt-1', 'user-1');

  assert.equal(result.status, 404);
  assert.equal(queryCalls.some(({ sql }) => sql.includes('DELETE FROM device_tokens')), false);
});

test('admin resident removal also deletes that resident\'s push tokens for the apartment', async () => {
  const { query, queryCalls } = createQueryRecorder((sql) => {
    if (sql.includes('DELETE FROM apartment_residents')) return { rows: [{ apartment_id: 'apt-1' }] };
    return { rows: [] };
  });

  const result = await loadAdminRoutes(query).removeResident('apt-1', 'user-1');

  assert.deepEqual(result, { success: true });
  const tokenDelete = queryCalls.find(({ sql }) => sql.includes('DELETE FROM device_tokens'));
  assert.ok(tokenDelete, 'push tokens should be deleted');
  assert.deepEqual(tokenDelete.params, ['apt-1', 'user-1']);
});

test('admin resident removal leaves push tokens alone when nothing was removed', async () => {
  const { query, queryCalls } = createQueryRecorder(() => ({ rows: [] }));

  const result = await loadAdminRoutes(query).removeResident('apt-1', 'user-1');

  assert.equal(result.status, 404);
  assert.equal(queryCalls.some(({ sql }) => sql.includes('DELETE FROM device_tokens')), false);
});
