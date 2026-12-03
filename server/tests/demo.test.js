const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { test } = require('node:test');
const { createFixture } = require('./fixture');

test('public demo state is scoped, expires, and stays within capacity under concurrent creation', async t => {
  const { config, connection, start } = await createFixture(t, { ALLOW_REGISTRATION: 'false' });
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const mutation = { 'X-Requested-With': 'FileServer' };
  const json = { ...mutation, 'Content-Type': 'application/json' };
  const request = (path, options) => fetch(base + path, options);
  const create = () => request('/api/demo', { method: 'POST', headers: mutation });
  const receive = (token, path = '', data) => request('/api/receive' + path, {
    headers: { ...json, 'X-Handoff-Token': token },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
  });

  const ready = await request('/ready');
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ready.json(), { status: 'ready' });
  assert.equal((await request('/api/demo', { method: 'POST' })).status, 403);
  const registration = await request('/api/auth/register', {
    method: 'POST', headers: json,
    body: JSON.stringify({ email: 'fixture@example.test', password: 'Synthetic password 2026!' }),
  });
  assert.equal(registration.status, 403);
  assert.equal(await connection.db.collection('users').countDocuments(), 0);

  const instances = await Promise.all([create(), create()]);
  assert.deepEqual(instances.map(response => response.status), [201, 201]);
  const [{ token: first }, { token: second }] = await Promise.all(instances.map(response => response.json()));
  assert.ok(first !== second, 'Independent demo sessions need different tokens.');
  const [firstView, secondView] = await Promise.all([first, second].map(async token => (await receive(token)).json()));
  assert.equal(firstView.demo, true);
  assert.ok(firstView.challenge !== secondView.challenge, 'Verification challenges must be independent.');
  assert.equal(firstView.files.length, 3);
  assert.deepEqual(firstView.files, secondView.files);
  const file = firstView.files[0];
  const download = await receive(first, '/files/' + file.id + '/download');
  assert.equal(download.status, 200);
  const hash = createHash('sha256').update(firstView.challenge);
  const proof = hash.update(Buffer.from(await download.arrayBuffer())).digest('hex');
  const verification = '/files/' + file.id + '/verify';
  assert.equal((await receive(first, verification, { proof })).status, 204);
  assert.equal((await receive(second, verification, { proof })).status, 422);
  assert.equal((await receive(first, '/confirm', { recipientName: 'Fixture' })).status, 409);
  assert.equal((await (await receive(first)).json()).files[0].verified, true);
  assert.equal((await (await receive(second)).json()).files[0].verified, false);

  const privateId = randomBytes(12).toString('hex');
  assert.equal((await receive(first, '/files/' + privateId + '/download')).status, 404);
  for (const route of ['/api/files', '/api/handoffs', '/api/files/' + privateId + '/download']) {
    const response = await request(route, { headers: { 'X-Handoff-Token': first } });
    assert.equal(response.status, 401);
  }
  assert.equal(await connection.db.collection('files').countDocuments(), 0);
  assert.deepEqual(await fs.readdir(config.storagePath), []);
  assert.deepEqual(await fs.readdir(config.tempPath), []);

  const records = connection.db.collection('handoffs');
  assert.ok((await records.indexes()).some(index => index.key.purgeAt === 1 && index.expireAfterSeconds === 0));
  const stored = await records.find({ demo: true }).toArray();
  assert.equal(stored.length, 2);
  for (const handoff of stored) {
    assert.equal(handoff.owner, undefined);
    assert.deepEqual(handoff.purgeAt, handoff.expiresAt);
  }
  const digest = createHash('sha256').update(first).digest('hex');
  await records.updateOne({ tokenHash: digest }, { $set: { expiresAt: new Date(0) } });
  const expired = await receive(first);
  assert.equal(expired.status, 410);
  assert.match((await expired.json()).message, /Start a new sample/);
  assert.equal((await receive(second)).status, 200);

  const purgeAt = stored[0].purgeAt;
  await records.insertMany(Array.from({ length: 247 }, (_, index) => ({
    demo: true, purgeAt, tokenHash: 'capacity-fixture-' + index,
  })));
  const nearCapacity = await Promise.all([create(), create()]);
  assert.deepEqual(nearCapacity.map(response => response.status).sort(), [201, 503]);
  assert.equal(await records.countDocuments({ demo: true }), 250);
});
