const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { Pool } = require('pg');
const { GenericContainer, Wait, getContainerRuntimeClient } = require('testcontainers');

const SQL_DIR = path.join(__dirname, '..', '..', 'sql');

async function canRunPostgresIntegration() {
  if (process.env.POSTGRES_TEST_MODE === 'embedded') return true;
  try {
    await getContainerRuntimeClient();
    return true;
  } catch {
    return false;
  }
}

async function loadSqlFiles() {
  const fileNames = (await fs.readdir(SQL_DIR))
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort();

  const sql = [];
  for (const fileName of fileNames) {
    const fullPath = path.join(SQL_DIR, fileName);
    sql.push(await fs.readFile(fullPath, 'utf8'));
  }
  return sql.join('\n\n');
}

async function startPostgresHarness() {
  if (process.env.POSTGRES_TEST_MODE === 'embedded') return startEmbeddedHarness();
  const container = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({
      POSTGRES_DB: 'vidrom_test',
      POSTGRES_USER: 'vidrom',
      POSTGRES_PASSWORD: 'vidrom',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();

  const pool = new Pool({
    host: container.getHost(),
    port: container.getMappedPort(5432),
    database: 'vidrom_test',
    user: 'vidrom',
    password: 'vidrom',
    ssl: false,
  });

  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await pool.query(await loadSqlFiles());
  } catch (error) {
    await pool.end();
    await container.stop();
    throw error;
  }

  return {
    container,
    pool,
    ...trackedQueries(pool),
    async close() {
      await pool.end();
      await container.stop();
    },
  };
}

async function startEmbeddedHarness() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const databaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vidrom-pg-test-'));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const assignedPort = server.address().port;
      server.close((error) => error ? reject(error) : resolve(assignedPort));
    });
  });
  const postgres = new EmbeddedPostgres({
    databaseDir, port, user: 'vidrom', password: 'vidrom', persistent: false,
    onLog() {}, onError() {},
  });
  let pool;
  try {
    await postgres.initialise();
    await postgres.start();
    await postgres.createDatabase('vidrom_test');
    pool = new Pool({ host: 'localhost', port, database: 'vidrom_test', user: 'vidrom', password: 'vidrom', ssl: false });
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await pool.query(await loadSqlFiles());
  } catch (error) {
    if (pool) await pool.end();
    await postgres.stop().catch(() => {});
    await fs.rm(databaseDir, { recursive: true, force: true });
    throw error;
  }
  return {
    pool,
    ...trackedQueries(pool),
    async close() {
      await pool.end();
      await postgres.stop();
      await fs.rm(databaseDir, { recursive: true, force: true });
    },
  };
}

function trackedQueries(pool) {
  const pending = new Set();
  return {
    query(text, params) {
      const result = pool.query(text, params);
      pending.add(result);
      result.then(() => pending.delete(result), () => pending.delete(result));
      return result;
    },
    async drain() {
      // Push callbacks can schedule another query after the previous one ends.
      do {
        await Promise.allSettled([...pending]);
        await new Promise((resolve) => setImmediate(resolve));
      } while (pending.size);
    },
  };
}

module.exports = {
  canRunPostgresIntegration,
  startPostgresHarness,
};