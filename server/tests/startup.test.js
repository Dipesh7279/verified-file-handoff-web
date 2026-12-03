const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { createFixture } = require('./fixture');

const exec = promisify(execFile);

test('startup reports duplicate records without exposing their values', async t => {
  const { config, connection } = await createFixture(t);
  const email = 'startup-duplicate-fixture@example.test';
  const users = connection.db.collection('users');
  await users.insertMany([
    { email, passwordHash: 'synthetic' },
    { email, passwordHash: 'synthetic' },
  ]);

  // Run the real entry point in an isolated directory that has no user .env.
  const serverDirectory = path.resolve(__dirname, '..');
  const copy = path.join(path.dirname(config.storagePath), 'app');
  await fs.mkdir(path.join(copy, 'public'), { recursive: true });
  for (const entry of ['server.js', 'package.json', 'src']) {
    await fs.cp(path.join(serverDirectory, entry), path.join(copy, entry), { recursive: true });
  }

  await assert.rejects(exec(process.execPath, ['server.js'], {
    cwd: copy,
    windowsHide: true,
    timeout: 15000,
    env: {
      ...process.env,
      NODE_PATH: path.join(serverDirectory, 'node_modules'),
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      MONGODB_URI: config.mongoUri,
      STORAGE_PATH: config.storagePath,
      TEMP_PATH: config.tempPath,
      MAX_FILE_SIZE: String(config.maxFileSize),
      MAX_ACCOUNT_STORAGE_BYTES: '0',
      TRUST_PROXY_HOPS: '0',
    },
  }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Duplicate records prevented creation of a unique index/);
    assert.match(error.stderr, /resolve the duplicate records before restarting/);
    const output = error.stdout + error.stderr;
    assert.ok(!output.includes(email), 'Startup output exposed the duplicate value.');
    assert.ok(!output.includes(config.mongoUri), 'Startup output exposed the database connection string.');
    assert.doesNotMatch(output, /E11000|MongoServerError/);
    return true;
  });

  assert.equal(await users.countDocuments({ email }), 2);
});
