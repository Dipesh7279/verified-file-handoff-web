const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { initializeStorage } = require('../src/config/storage');
const { initializeModels } = require('../src/models');
const { createUploads } = require('../src/services/uploads');
const { createStaging } = require('../src/services/staging');
const { createFixture } = require('./fixture');

test('upload recovery preserves a committed file and removes an uncommitted copy', async t => {
  const { config, connection, start } = await createFixture(t);
  const storage = await initializeStorage(config);
  const { File } = await initializeModels(connection);
  const uploads = createUploads(File, storage);
  const owner = new Types.ObjectId();
  const bytes = Buffer.from([1, 2, 0, 255, 4]);
  const source = path.join(storage.tempPath, storage.newStagedUploadName());
  await fs.writeFile(source, bytes);
  let failCommit;
  const update = File.findOneAndUpdate.bind(File);
  t.mock.method(File, 'findOneAndUpdate', (...args) => {
    if (!args[1].$unset || !failCommit) return update(...args);
    const outcome = failCommit;
    failCommit = undefined;
    return {
      async lean() {
        if (outcome === 'committed') await update(...args).lean();
        throw new Error('Simulated interruption while committing upload metadata.');
      },
    };
  });

  for (const outcome of ['committed', 'uncommitted']) {
    const name = outcome + '.txt';
    failCommit = outcome;
    await assert.rejects(
      uploads.save({ path: source, originalname: name, size: bytes.length }, owner),
      { status: 503 },
    );
    const file = await File.findOne({ name }).lean();
    assert.deepEqual(await fs.readFile(storage.filePath(file.storageKey)), bytes);
    assert.equal(file.uploadState, outcome === 'committed' ? undefined : 'pending');

    await uploads.recover();
    if (outcome === 'committed') {
      assert.ok(await File.exists({ _id: file._id }));
      assert.deepEqual(await fs.readFile(storage.filePath(file.storageKey)), bytes);
    } else {
      assert.equal(await File.exists({ _id: file._id }), null);
      await assert.rejects(fs.stat(storage.filePath(file.storageKey)), { code: 'ENOENT' });
    }
  }

  const abandonedKey = randomUUID();
  const abandoned = await File.create({
    owner, storageKey: abandonedKey, name: 'interrupted.txt', size: bytes.length, uploadState: 'pending', uploadCopy: true,
  });
  await storage.save(source, abandonedKey, abandoned._id);
  const existingStage = path.join(storage.tempPath, 'existing-fixture.txt');
  await fs.writeFile(existingStage, bytes);

  await start();
  assert.equal(await File.countDocuments(), 1);
  assert.equal((await fs.readdir(config.storagePath)).length, 1);
  await assert.rejects(fs.stat(storage.filePath(abandonedKey)), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(storage.tempPath), ['existing-fixture.txt']);
  assert.deepEqual(await fs.readFile(existingStage), bytes);
});

test('exclusive destination conflicts preserve existing bytes and release the reservation', async t => {
  const { connection, config } = await createFixture(t);
  const storage = await initializeStorage(config);
  const { File } = await initializeModels(connection);
  const owner = new Types.ObjectId();
  const existing = Buffer.from([255, 6, 0, 54]);
  const incoming = Buffer.from([4, 0, 255]);
  const source = path.join(storage.tempPath, storage.newStagedUploadName());
  await fs.writeFile(source, incoming);
  let destination;
  const uploads = createUploads(File, {
    ...storage,
    async save(staged, key, id) {
      destination = storage.filePath(key);
      await fs.writeFile(destination, existing, { flag: 'wx' });
      await storage.save(staged, key, id);
    },
  }, 3);
  await assert.rejects(uploads.save({ path: source, originalname: 'conflict.txt', size: 3 }, owner), { status: 409 });
  await createUploads(File, storage, 3).recover();
  assert.equal(await File.countDocuments({ owner }), 0);
  assert.deepEqual(await fs.readFile(destination), existing);
  assert.deepEqual(await fs.readdir(config.storagePath), [path.basename(destination)]);
});

test('a failed staging cleanup holds its slot until recovery removes the file', async () => {
  const file = 'staged fixture';
  let unavailable = true;
  const staging = createStaging({
    newStagedUploadName: () => file,
    async removeStage(name) {
      assert.equal(name, file);
      if (unavailable) throw new Error('Fixture file is still open.');
    },
  }, 9, 8);
  assert.equal(staging.acquire(), file);
  await staging.release(file, true);
  assert.equal(staging.acquire(), null);
  await staging.recover();
  assert.equal(staging.acquire(), null);
  unavailable = false;
  await staging.recover();
  assert.equal(staging.acquire(), file);
  await staging.release(file, true);
});

test('recovery completes a pending deletion and releases account quota after the bytes are gone', async t => {
  const { connection, config } = await createFixture(t);
  const storage = await initializeStorage(config);
  const { File } = await initializeModels(connection);
  const owner = new Types.ObjectId();
  const source = path.join(storage.tempPath, storage.newStagedUploadName());
  await fs.writeFile(source, 'one');
  const uploads = createUploads(File, storage, 3);
  const staged = { path: source, originalname: 'first.txt', size: 3 };
  const uploaded = await uploads.save(staged, owner);
  const deleting = await File.findByIdAndUpdate(uploaded._id, { deleting: true }, { returnDocument: 'after' });
  const mock = t.mock.method(File, 'deleteOne', () => { throw new Error('Fixture metadata write failed.'); });
  await assert.rejects(uploads.remove(deleting), /Fixture metadata write failed/);
  mock.mock.restore();
  await assert.rejects(fs.stat(storage.filePath(uploaded.storageKey)), { code: 'ENOENT' });
  await assert.rejects(uploads.save(staged, owner), { status: 413 });
  await uploads.recover();
  assert.equal(await File.countDocuments({ deleting: true }), 0);
  const replacement = await uploads.save(staged, owner);
  assert.equal(replacement.uploadState, undefined);
  assert.deepEqual(await fs.readdir(config.storagePath), [replacement.storageKey]);
});

test('reconciliation skips a currently active upload', async t => {
  const { connection, config } = await createFixture(t);
  const storage = await initializeStorage(config);
  const { File } = await initializeModels(connection);
  const owner = new Types.ObjectId();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const uploads = createUploads(File, {
    ...storage,
    async save(...args) {
      entered.resolve();
      await release.promise;
      await storage.save(...args);
    },
  });
  const source = path.join(storage.tempPath, storage.newStagedUploadName());
  await fs.writeFile(source, 'fixture');
  const pending = uploads.save({ path: source, originalname: 'active.txt', size: 7 }, owner);
  try {
    await Promise.race([entered.promise, pending]);
    await uploads.recover();
    assert.equal(await File.countDocuments({ uploadState: 'pending' }), 1);
  } finally {
    release.resolve();
  }
  const result = await pending;
  assert.equal(result.uploadState, undefined);
  assert.equal(await fs.readFile(storage.filePath(result.storageKey), 'utf8'), 'fixture');
});
