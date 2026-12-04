const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { canRunPostgresIntegration, startPostgresHarness } = require('./postgresHarness');

test('migrations replay on an empty database and preserve legacy door codes on upgrade', async (t) => {
  if (!await canRunPostgresIntegration()) {
    t.skip('PostgreSQL runtime unavailable');
    return;
  }
  const harness = await startPostgresHarness();
  t.after(() => harness.close());
  const migration = await fs.readFile(path.join(__dirname, '../../sql/003-move-door-code-to-intercoms.sql'), 'utf8');
  const { rows: [building] } = await harness.query("INSERT INTO buildings (name, address) VALUES ('Migration test', 'Test') RETURNING id");
  const { rows: [intercom] } = await harness.query("INSERT INTO intercoms (building_id, name, door_code) VALUES ($1, 'Gate', '5678') RETURNING id", [building.id]);
  // Replaying this migration after the legacy column is gone must be harmless.
  await harness.query(migration);
  assert.equal((await harness.query('SELECT door_code FROM intercoms WHERE id = $1', [intercom.id])).rows[0].door_code, '5678');
  await harness.query('ALTER TABLE buildings ADD COLUMN door_code VARCHAR(20)');
  await harness.query("UPDATE buildings SET door_code = '1234' WHERE id = $1", [building.id]);
  const { rows: [configured] } = await harness.query("INSERT INTO intercoms (building_id, name, door_code) VALUES ($1, 'Configured gate', '9999') RETURNING id", [building.id]);
  await harness.query('UPDATE intercoms SET door_code = NULL WHERE id = $1', [intercom.id]);
  await harness.query(migration);
  assert.equal((await harness.query('SELECT door_code FROM intercoms WHERE id = $1', [intercom.id])).rows[0].door_code, '1234');
  assert.equal((await harness.query('SELECT door_code FROM intercoms WHERE id = $1', [configured.id])).rows[0].door_code, '9999');
  assert.equal((await harness.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'buildings' AND column_name = 'door_code'")).rowCount, 0);
});