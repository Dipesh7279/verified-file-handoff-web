const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { ObjectId } = require('mongoose').Types;
const { createFixture } = require('./fixture');
const express = require('express');
const { once } = require('node:events');
const { createSenderHandoffs } = require('../src/routes/handoffs');

test('creation rejects a third in-flight job and releases capacity after completion', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const owner = new ObjectId();
  const { config, start } = await createFixture(t);
  await start();
  const source = path.join(config.tempPath, 'creation-fixture.txt');
  await fs.writeFile(source, 'fixture');
  const file = { _id: new ObjectId(), size: 7, name: 'fixture.txt', storageKey: 'synthetic' };
  let saves = 0;
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.user = { _id: owner }; next(); });
  app.use(createSenderHandoffs({
    File: { find: () => ({ lean: async () => [file] }) },
    Handoff: { create: async record => {
      if (++saves === 2) entered.resolve();
      await release.promise;
      return { ...record, _id: new ObjectId(), verifiedFileIds: [] };
    } },
  }, { filePath: () => source }));
  app.use((error, _req, res, _next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  const issue = () => fetch('http://127.0.0.1:' + server.address().port, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileIds: [file._id], expiresInHours: 1 }),
  });
  const first = issue();
  const second = issue();
  try {
    await entered.promise;
    const busy = await issue();
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('Retry-After'), '3');
    assert.equal(saves, 2);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 201);
  assert.equal((await second).status, 201);
  assert.equal((await issue()).status, 201);
});

test('handoffs scope access, preserve their manifest and issue one receipt', async t => {
  const { config, connection, start } = await createFixture(t);
  const running = await start();
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const handoffs = connection.db.collection('handoffs');
  const fileRecords = connection.db.collection('files');
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

  function request(route, { method = 'GET', cookie, token, json, body } = {}) {
    const headers = new Headers();
    if (method !== 'GET') headers.set('X-Requested-With', 'FileServer');
    if (cookie) headers.set('Cookie', cookie);
    if (token) headers.set('X-Handoff-Token', token);
    if (json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(json);
    }
    return fetch(base + route, { method, headers, body, signal: AbortSignal.timeout(10000) });
  }
  async function account(email) {
    const json = { email, password: 'Synthetic password 2026!' };
    assert.equal((await request('/api/auth/register', { method: 'POST', json })).status, 201);
    const login = await request('/api/auth/login', { method: 'POST', json });
    assert.equal(login.status, 200);
    return login.headers.get('set-cookie').split(';')[0];
  }
  async function upload(cookie, name, bytes) {
    const body = new FormData();
    body.append('file', new Blob([bytes], { type: 'text/plain' }), name);
    const result = await request('/api/files', { method: 'POST', cookie, body });
    assert.equal(result.status, 201);
    return (await result.json()).file.id;
  }
  const share = (cookie, fileIds) => request('/api/handoffs', {
    method: 'POST', cookie, json: { fileIds, expiresInHours: 1 },
  });

  const owner = await account('handoff-owner@example.test');
  const other = await account('handoff-other@example.test');
  const bytes = Buffer.from([1, 2, 0, 255, 10]);
  const first = await upload(owner, 'shared.txt', bytes);
  const second = await upload(owner, 'second.txt', bytes);
  const privateFile = await upload(other, 'private.txt', Buffer.from('private'));
  assert.equal((await share(other, [first])).status, 404);
  assert.equal((await share(owner, [first, privateFile])).status, 404);
  assert.equal(await handoffs.countDocuments(), 0);

  const secondRecord = await fileRecords.findOne({ _id: new ObjectId(second) });
  const source = path.join(config.storagePath, secondRecord.storageKey);
  const parked = path.join(config.tempPath, secondRecord.storageKey);
  await fs.rename(source, parked);
  try {
    assert.equal((await share(owner, [first, second])).status, 409);
    assert.equal(await handoffs.countDocuments(), 0);
  } finally {
    await fs.rename(parked, source);
  }

  const created = await share(owner, [first]);
  assert.equal(created.status, 201);
  const { handoff, token } = await created.json();
  assert.ok(new Date(handoff.expiresAt) > new Date());
  assert.ok(typeof token === 'string' && token.length === 43);
  const row = await handoffs.findOne({ _id: new ObjectId(handoff.id) });
  assert.ok(row.tokenHash === sha256(token));
  assert.ok(!JSON.stringify(row).includes(token));
  const ownList = await request('/api/handoffs', { cookie: owner });
  assert.ok(!(await ownList.text()).includes(token));
  assert.deepEqual(await (await request('/api/handoffs', { cookie: other })).json(), { handoffs: [] });
  assert.equal((await request('/api/handoffs/' + handoff.id, { method: 'DELETE', cookie: other })).status, 404);
  assert.equal((await request('/api/receive')).status, 404);
  assert.equal((await request('/api/files')).status, 401);

  const manifest = await (await request('/api/receive', { token })).json();
  assert.deepEqual(manifest.files, [{ id: first, name: 'shared.txt', size: bytes.length, checksum: sha256(bytes), verified: false }]);
  assert.ok(!JSON.stringify(manifest).includes(row.manifest[0].verificationHash));
  const confirm = name => request('/api/receive/confirm', {
    method: 'POST', token, json: { recipientName: name },
  });
  const verify = proof => request('/api/receive/files/' + first + '/verify', { method: 'POST', token, json: { proof } });
  assert.equal((await confirm('Recipient')).status, 409);
  assert.equal((await request('/api/receive/files/' + privateFile + '/download', { token })).status, 404);
  assert.equal((await verify(sha256(bytes))).status, 422);
  assert.equal((await confirm('Recipient')).status, 409);
  const download = await request('/api/receive/files/' + first + '/download', { token });
  assert.equal(download.status, 200);
  const downloaded = Buffer.from(await download.arrayBuffer());
  assert.deepEqual(downloaded, bytes);
  assert.equal((await verify(sha256(Buffer.concat([Buffer.from(manifest.challenge), downloaded])))).status, 204);
  const confirmations = await Promise.all(['First name', 'Second name', 'Third name'].map(confirm));
  assert.ok(confirmations.every(response => response.status === 200));
  const receipts = await Promise.all(confirmations.map(response => response.json()));
  assert.deepEqual(receipts, Array(3).fill(receipts[0]));
  assert.deepEqual(await (await confirm('Later name')).json(), receipts[0]);
  assert.equal(await handoffs.countDocuments({ receipt: { $ne: null } }), 1);

  const firstRecord = await fileRecords.findOne({ _id: new ObjectId(first) });
  const firstPath = path.join(config.storagePath, firstRecord.storageKey);
  const firstParked = path.join(config.tempPath, firstRecord.storageKey);
  await fs.rename(firstPath, firstParked);
  try {
    assert.equal((await request('/api/receive/files/' + first + '/download', { token })).status, 404);
    const list = await (await request('/api/handoffs', { cookie: owner })).json();
    assert.equal(list.handoffs[0].unavailableCount, 1);
    assert.deepEqual(list.handoffs[0].receipt, receipts[0].receipt);
  } finally {
    await fs.rename(firstParked, firstPath);
  }

  assert.equal((await request('/api/files/' + first, { method: 'DELETE', cookie: owner })).status, 204);
  assert.equal((await request('/api/receive/files/' + first + '/download', { token })).status, 404);
  const senderHandoff = (await (await request('/api/handoffs', { cookie: owner })).json()).handoffs[0];
  assert.equal(senderHandoff.unavailableCount, 1);
  assert.deepEqual(senderHandoff.receipt, receipts[0].receipt);
  assert.equal((await request('/api/handoffs/' + handoff.id, { method: 'DELETE', cookie: owner })).status, 204);
  const revoked = await request('/api/receive', { token });
  assert.equal(revoked.status, 410);
  assert.match((await revoked.json()).message, /revoked/);
  assert.equal((await confirm('After revoke')).status, 410);

  const expiring = await share(owner, [second]);
  assert.equal(expiring.status, 201);
  const exp = await expiring.json();
  await handoffs.updateOne({ _id: new ObjectId(exp.handoff.id) }, { $set: { expiresAt: new Date(0) } });
  const expired = await request('/api/receive', { token: exp.token });
  assert.equal(expired.status, 410);
  assert.match((await expired.json()).message, /expired/);
  assert.equal((await request('/api/receive/files/' + second + '/download', { token: exp.token })).status, 410);
});
