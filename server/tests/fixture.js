const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server');
const { connectDatabase } = require('../src/config/database');
const { readConfig } = require('../src/config/environment');

async function createFixture(t, environment = {}) {
  const uri = new URL(process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017');
  assert.equal(uri.protocol, 'mongodb:');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname), 'Use a local test MongoDB.');
  const name = 'file_server_test_' + randomUUID().replaceAll('-', '');
  uri.pathname = '/' + name;

  const root = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(root, 'file-server-tests-'));
  let running;
  let connection;
  t.after(async () => {
    try {
      await running?.close();
    } finally {
      try {
        if (connection) {
          try {
            assert.equal(connection.name, name);
            await connection.dropDatabase();
          } finally {
            await connection.close();
          }
        }
      } finally {
        assert.equal(path.dirname(directory), root);
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  });

  const config = readConfig({
    NODE_ENV: 'test',
    MAX_FILE_SIZE: '4096',
    ...environment,
    PORT: '0',
    MONGODB_URI: uri.href,
    STORAGE_PATH: path.join(directory, 'files'),
    TEMP_PATH: path.join(directory, 'temp'),
  });
  connection = await connectDatabase(config.mongoUri);
  return {
    config,
    connection,
    async start() {
      running = await startServer(config);
      return running;
    },
  };
}

module.exports = { createFixture };
