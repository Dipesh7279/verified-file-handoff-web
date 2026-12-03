const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { ObjectId } = require('mongoose').Types;
const { createFixture } = require('./fixture');

test('legacy handoffs keep unchanged verification, archive revision receipts, and reject conflicting changes', async t => {
  const { config, connection, start } = await createFixture(t);
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  function request(route, { method = 'GET', cookie, token, json, body } = {}) {
    const headers = new Headers();
    if (method !== 'GET') headers.set('X-Requested-With', 'FileServer');
    if (cookie) headers.set('Cookie', cookie);
    if (token) headers.set('X-Handoff-Token', token);
    if (json) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(json);
    }
    return fetch(base + route, { method, headers, body, signal: AbortSignal.timeout(10000) });
  }
  async function account(email) {
    const json = { email, password: 'Synthetic fixture password 2026!' };
    assert.equal((await request('/api/auth/register', { method: 'POST', json })).status, 201);
    const login = await request('/api/auth/login', { method: 'POST', json });
    assert.equal(login.status, 200);
    return login.headers.get('set-cookie').split(';')[0];
  }
  async function upload(cookie, name, text) {
    const body = new FormData();
    body.append('file', new Blob([text], { type: 'text/plain' }), name);
    const result = await request('/api/files', { method: 'POST', cookie, body });
    assert.equal(result.status, 201);
    return (await result.json()).file.id;
  }

  const owner = await account('replacement-owner@example.test');
  const other = await account('replacement-other@example.test');
  const [report, photos, notes, corrected, final, unavailable, privateFile] = await Promise.all([
    upload(owner, 'Inspection.txt', 'report'),
    upload(owner, 'Checklist.txt', 'photos'),
    upload(owner, 'Checklist.txt', 'old notes'),
    upload(owner, 'Checklist.txt', 'corrected notes'),
    upload(owner, 'Final notes.txt', 'final notes'),
    upload(owner, 'Unavailable.txt', 'parked'),
    upload(other, 'Other account.txt', 'private'),
  ]);
  const created = await request('/api/handoffs', {
    method: 'POST', cookie: owner, json: { fileIds: [report, photos, notes], expiresInHours: 1 },
  });
  assert.equal(created.status, 201);
  const { token, handoff } = await created.json();
  const id = new ObjectId(handoff.id);
  const records = connection.db.collection('handoffs');
  await records.updateOne({ _id: id }, { $unset: { revision: 1, replacement: 1, receiptHistory: 1 } });
  const receive = (route = '', options) => request('/api/receive' + route, { token, ...options });
  const view = async () => (await receive()).json();
  const open = (fileId, revision) => receive('/files/' + fileId + '/replacement', {
    method: 'POST', json: { revision, reason: 'The notes need the corrected entrance.' },
  });
  const apply = (fileId, current, cookie = owner) => request('/api/handoffs/' + handoff.id + '/replacement', {
    method: 'POST', cookie, json: { fileId, revision: current.revision, requestId: current.replacement.id },
  });
  const confirm = (revision, recipientName = 'Synthetic reviewer') => receive('/confirm', {
    method: 'POST', json: { revision, recipientName },
  });
  const verify = (fileId, revision, proof) => receive('/files/' + fileId + '/verify', {
    method: 'POST', json: { revision, proof },
  });
  async function verifyDownload(current, fileId, text) {
    const download = await receive('/files/' + fileId + '/download');
    assert.equal(download.status, 200);
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(text));
    assert.equal(current.files.find(file => file.id === fileId).checksum, hash(bytes));
    const proof = hash(Buffer.concat([Buffer.from(current.challenge), bytes]));
    assert.equal((await verify(fileId, current.revision, proof)).status, 204);
  }

  const legacy = await view();
  assert.equal(legacy.revision, 1);
  await Promise.all([verifyDownload(legacy, report, 'report'), verifyDownload(legacy, photos, 'photos')]);
  const requests = await Promise.all([open(notes, 1), open(notes, 1)]);
  assert.deepEqual(requests.map(response => response.status).sort(), [204, 409]);
  const pending = await view();
  assert.equal(pending.replacement.fileId, notes);
  assert.equal((await confirm(1)).status, 409);
  assert.equal((await apply(corrected, pending, other)).status, 404);
  assert.equal((await apply(privateFile, pending)).status, 404);
  assert.equal((await apply(photos, pending)).status, 409);
  assert.equal((await receive('/demo/replacement', {
    method: 'POST', json: { revision: 1, requestId: pending.replacement.id },
  })).status, 404);

  const missing = await connection.db.collection('files').findOne({ _id: new ObjectId(unavailable) });
  const source = path.join(config.storagePath, missing.storageKey);
  const parked = path.join(config.tempPath, 'parked-replacement');
  await fs.rename(source, parked);
  try {
    assert.equal((await apply(unavailable, pending)).status, 409);
    assert.deepEqual(await view(), pending);
  } finally {
    await fs.rename(parked, source);
  }
  const dismiss = () => receive('/replacement', {
    method: 'DELETE', json: { revision: 1, requestId: pending.replacement.id },
  });
  assert.equal((await dismiss()).status, 204);
  assert.equal((await view()).replacement, null);
  assert.equal((await open(notes, 1)).status, 204);
  assert.equal((await dismiss()).status, 409);
  const reopened = await view();
  const approvals = await Promise.all([apply(corrected, reopened), apply(corrected, reopened)]);
  assert.deepEqual(approvals.map(response => response.status).sort(), [204, 409]);

  const revised = await view();
  assert.equal(revised.revision, 2);
  assert.equal(revised.expiresAt, legacy.expiresAt);
  assert.equal(revised.replacement, null);
  assert.deepEqual(revised.files.map(file => [file.id, file.verified]), [[report, true], [photos, true], [corrected, false]]);
  assert.equal((await receive('/files/' + notes + '/download')).status, 404);
  const stale = await verify(photos, 1, '0'.repeat(64));
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).message, /Refresh the handoff/);
  assert.equal((await confirm(1)).status, 409);
  assert.equal((await confirm(undefined)).status, 409);
  await verifyDownload(revised, corrected, 'corrected notes');
  const firstConfirmation = await confirm(2);
  assert.equal(firstConfirmation.status, 200);
  const { receipt: earlierReceipt } = await firstConfirmation.json();

  assert.equal((await open(corrected, 2)).status, 204);
  assert.deepEqual((await (await confirm(2, 'Retry')).json()).receipt, earlierReceipt);
  assert.equal((await apply(final, await view())).status, 204);
  const latest = await view();
  assert.deepEqual(latest.files.map(file => file.verified), [true, true, false]);
  assert.equal(latest.receipt, null);
  assert.equal(latest.receiptHistory.length, 1);
  assert.equal(latest.receiptHistory[0].revision, 2);
  assert.deepEqual(latest.receiptHistory[0].receipt, earlierReceipt);
  assert.equal(latest.receiptHistory[0].files[2].checksum, hash('corrected notes'));
  await verifyDownload(latest, final, 'final notes');
  const repeats = await Promise.all([confirm(3), confirm(3, 'Other retry name')]);
  assert.ok(repeats.every(response => response.status === 200));
  const [firstReceipt, secondReceipt] = await Promise.all(repeats.map(response => response.json()));
  assert.deepEqual(firstReceipt, secondReceipt);
  const sender = (await (await request('/api/handoffs', { cookie: owner })).json()).handoffs[0];
  assert.equal(sender.revision, 3);
  assert.deepEqual(sender.receipt, firstReceipt.receipt);
  assert.deepEqual(sender.receiptHistory, latest.receiptHistory);

  await records.updateOne({ _id: id }, { $set: { expiresAt: new Date(0) } });
  assert.equal((await open(final, 3)).status, 410);
  await records.updateOne({ _id: id }, { $set: { expiresAt: new Date(latest.expiresAt) } });
  assert.equal((await request('/api/handoffs/' + handoff.id, { method: 'DELETE', cookie: owner })).status, 204);
  assert.equal((await open(final, 3)).status, 410);
  const stored = await records.findOne({ _id: id });
  assert.equal(stored.revision, 3);
  assert.equal(stored.verifiedFileIds.length, 3);
  assert.equal(stored.receiptHistory.length, 1);
});
