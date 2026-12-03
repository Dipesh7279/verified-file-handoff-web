const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readConfig } = require('../src/config/environment');
const { initializeStorage } = require('../src/config/storage');

test('configuration validates numbers and uses a local browser address by default', () => {
  const env = { MONGODB_URI: 'mongodb://127.0.0.1:27017/test' };
  const config = readConfig({ ...env, PORT: '0', MAX_FILE_SIZE: '1024' });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 0);
  assert.equal(config.maxFileSize, 1024);
  assert.equal(config.maxAccountStorageBytes, 0);
  assert.throws(() => readConfig({ ...env, MAX_FILE_SIZE: '100MB' }), /MAX_FILE_SIZE/);
  assert.throws(() => readConfig({ ...env, MAX_FILE_SIZE: '-1' }), /MAX_FILE_SIZE/);
  assert.throws(() => readConfig({ ...env, PORT: '65536' }), /PORT/);
  assert.throws(() => readConfig({}), /MONGODB_URI/);
});

test('invalid environment names are rejected and production defaults are deployable', () => {
  const env = { MONGODB_URI: 'mongodb://127.0.0.1:27017/test' };
  assert.throws(() => readConfig({ ...env, NODE_ENV: 'prod' }), /NODE_ENV must be/);
  assert.throws(() => readConfig({ ...env, MAX_ACCOUNT_STORAGE_BYTES: '-1' }), /MAX_ACCOUNT_STORAGE_BYTES/);
  const productionEnv = {
    ...env, NODE_ENV: 'production',
    STORAGE_PATH: path.join(os.tmpdir(), 'files'),
    TEMP_PATH: path.join(os.tmpdir(), 'staging'),
  };
  const production = readConfig(productionEnv);
  assert.equal(production.production, true);
  assert.equal(production.host, '0.0.0.0');
  assert.equal(production.maxAccountStorageBytes, 500 * 1024 * 1024);
  assert.equal(readConfig({ ...productionEnv, HOST: '127.0.0.1' }).host, '127.0.0.1');
  assert.equal(production.storagePath, productionEnv.STORAGE_PATH);
  assert.equal(production.tempPath, productionEnv.TEMP_PATH);
  for (const name of ['STORAGE_PATH', 'TEMP_PATH']) {
    for (const value of [undefined, '', '   ', './relative']) {
      assert.throws(() => readConfig({ ...productionEnv, [name]: value }), new RegExp(name));
    }
  }
  assert.throws(() => readConfig({ ...env, MAX_FILE_SIZE: '8', MAX_STAGED_UPLOAD_BYTES: '8' }), /MAX_STAGED_UPLOAD_BYTES/);
});

test('storage is created privately and rejects invalid or overlapping paths', async t => {
  const root = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(root, 'file-server-config-'));
  t.after(async () => {
    assert.equal(path.dirname(dir), root);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const config = {
    publicPath: path.join(dir, 'public'),
    storagePath: path.join(dir, 'files'),
    tempPath: path.join(dir, 'temp'),
  };
  await fs.mkdir(config.publicPath);
  const storage = await initializeStorage(config);
  assert.ok((await fs.stat(storage.tempPath)).isDirectory());
  assert.ok((await fs.stat(config.storagePath)).isDirectory());
  await initializeStorage(config);

  await fs.writeFile(path.join(storage.tempPath, storage.newStagedUploadName()), 'interrupted upload');
  await fs.writeFile(path.join(storage.tempPath, 'existing-file.txt'), 'leave this alone');
  for (const name of await storage.listStagedUploads()) await storage.removeStage(name);
  assert.deepEqual(await fs.readdir(storage.tempPath), ['existing-file.txt']);

  const filePath = path.join(dir, 'already-a-file');
  await fs.writeFile(filePath, 'fixture');
  await assert.rejects(initializeStorage({ ...config, storagePath: filePath }), /STORAGE_PATH/);
  await assert.rejects(initializeStorage({ ...config, storagePath: config.publicPath }), /public web directory/);
  await assert.rejects(initializeStorage({ ...config, tempPath: config.storagePath }), /separate directories/);
});
