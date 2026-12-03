const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createFixture } = require('./fixture');
const { createApp } = require('../src/app');

function uploadBody(name, bytes) {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'text/plain' }), name);
  return body;
}

test('database outages affect registered routes while unmatched API requests remain 404', async t => {
  const connection = { readyState: 1, db: { command: async () => ({ ok: 1 }) } };
  const app = createApp({
    config: { environment: 'test', maxFileSize: 4096, publicPath: path.join(__dirname, '../public') },
    connection, models: {}, storage: {},
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (route, method = 'GET', headers) => fetch(base + route, { method, headers });
  const dashboard = { 'X-Requested-With': 'FileServer' };
  for (const ready of [true, false]) {
    connection.readyState = ready ? 1 : 0;
    assert.equal((await request('/ready')).status, ready ? 200 : 503);
    assert.equal((await request('/api')).status, 200);
    assert.equal((await request('/api/files')).status, ready ? 401 : 503);
    assert.equal((await request('/api/receive')).status, ready ? 404 : 503);
    assert.equal((await request('/api/handoffs', 'POST', dashboard)).status, ready ? 401 : 503);
    assert.equal((await request('/api/handoffs', 'POST')).status, 403);
    for (const [route, method] of [
      ['/api/unknown', 'GET'], ['/api/files/missing', 'GET'], ['/api/files', 'PUT'], ['/api/auth/me', 'POST'],
    ]) {
      const response = await request(route, method);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), {
        success: false, error: 'Not Found', message: 'This page or endpoint was not found.',
      });
    }
  }
});

test('sign-in rejects malformed stored hashes and rotates the session atomically', async t => {
  const { connection, start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const headers = { 'X-Requested-With': 'FileServer', 'Content-Type': 'application/json' };
  const email = 'login-recovery@example.test';
  const password = 'Synthetic password 2026!';
  const users = connection.db.collection('users');
  const post = (url, email, cookie) => fetch(base + '/api/auth/' + url, {
    method: 'POST', headers: cookie ? { ...headers, Cookie: cookie } : headers,
    body: JSON.stringify({ email, password }),
  });
  const me = cookie => fetch(base + '/api/auth/me', { headers: { Cookie: cookie } });

  const malformed = 'malformed-fixture@example.test';
  await users.insertOne({ email: malformed, passwordHash: 'broken:ab' });
  const rejected = await post('login', malformed);
  const missing = await post('login', 'unknown-fixture@example.test');
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('set-cookie'), null);
  assert.deepEqual(await rejected.json(), await missing.json());

  assert.equal((await post('register', email)).status, 201);
  const loggedIn = await post('login', email);
  assert.equal(loggedIn.status, 200);
  const previous = loggedIn.headers.get('set-cookie').split(';')[0];
  const previousHash = createHash('sha256').update(previous.slice(previous.indexOf('=') + 1)).digest('hex');
  // Tell the disposable database to reject any change to the stored token.
  await connection.db.command({ collMod: 'sessions', validator: { tokenHash: previousHash }, validationLevel: 'strict' });
  try {
    const failed = await post('login', email, previous);
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get('set-cookie'), null);
    assert.equal((await me(previous)).status, 200);
  } finally {
    await connection.db.command({ collMod: 'sessions', validator: {} });
  }

  const rotated = await post('login', email, previous);
  assert.equal(rotated.status, 200);
  const next = rotated.headers.get('set-cookie').split(';')[0];
  assert.equal((await me(previous)).status, 401);
  assert.equal((await me(next)).status, 200);
  assert.equal(await connection.db.collection('sessions').countDocuments(), 1);
});

test('request logging keeps the path and status and excludes query strings', async t => {
  const { start } = await createFixture(t, { NODE_ENV: 'development' });
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const logged = Promise.withResolvers();
  const write = process.stdout.write;
  t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (String(chunk).startsWith('GET /audit-log-check')) {
      logged.resolve(String(chunk));
      return true;
    }
    return write.call(this, chunk, ...args);
  });
  const response = await fetch(base + '/audit-log-check?fixture=omit-from-log');
  assert.equal(response.status, 404);
  assert.match(await logged.promise, /^GET \/audit-log-check 404 [\d.]+ ms\s*$/);
});

test('the real server supports private file transfers and enforces concurrent account quotas', async t => {
  const { config, connection, start } = await createFixture(t, { MAX_ACCOUNT_STORAGE_BYTES: '4096' });
  const running = await start();
  assert.equal(running.server.address().address, '127.0.0.1');
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const password = 'Test password 2026!';
  async function request(route, { method = 'GET', cookie, json, body, range, addHeader = true } = {}) {
    const headers = new Headers();
    if (method !== 'GET' && addHeader) headers.set('X-Requested-With', 'FileServer');
    if (cookie) headers.set('Cookie', cookie);
    if (range) headers.set('Range', range);
    if (json) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(json);
    }
    return fetch(base + route, { method, body, headers, signal: AbortSignal.timeout(10000) });
  }

  async function createAccount(email) {
    const json = { email, password };
    const created = await request('/api/auth/register', { method: 'POST', json });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { email });
    const login = await request('/api/auth/login', { method: 'POST', json });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { email });
    const session = login.headers.get('set-cookie');
    assert.match(session, /HttpOnly/i);
    assert.match(session, /SameSite=Strict/i);
    return session.split(';')[0];
  }

  const health = await request('/health');
  assert.equal((await health.json()).status, 'ok');
  const metadata = await (await request('/api')).json();
  assert.ok(metadata.endpoints.includes('POST /api/files'));
  assert.equal((await request('/api/admin')).status, 404);
  assert.match(await (await request('/')).text(), /Your files/);
  assert.equal((await request('/api/files')).status, 401);
  assert.equal((await request('/api/auth/logout', { method: 'POST', addHeader: false })).status, 403);

  const cookie = await createAccount('owner@example.test');
  const secondCookie = await createAccount('another@example.test');
  const invalid = await request('/api/auth/login', {
    method: 'POST', json: { email: 'owner@example.test', password: 'A different password' },
  });
  assert.equal(invalid.status, 401);
  const duplicate = await request('/api/auth/register', {
    method: 'POST', json: { email: 'OWNER@example.test', password },
  });
  assert.equal(duplicate.status, 409);

  const name = 'Relevé ✓.txt';
  const bytes = Buffer.alloc(4096, 0xef);
  bytes.set([0, 1, 2, 255], 20);
  const uploaded = await request('/api/files', { method: 'POST', cookie, body: uploadBody(name, bytes) });
  const result = await uploaded.json();
  assert.equal(uploaded.status, 201, JSON.stringify(result));
  const { file } = result;
  assert.equal(file.name, name);
  assert.equal(file.size, bytes.length);
  assert.deepEqual(await fs.readdir(config.tempPath), []);

  const list = await (await request('/api/files', { cookie })).json();
  assert.deepEqual(list.files, [file]);
  assert.deepEqual((await (await request('/api/files', { cookie: secondCookie })).json()).files, []);
  const fileUrl = '/api/files/' + file.id;
  const download = await request(fileUrl + '/download', { cookie });
  assert.equal(download.status, 200);
  const attachment = download.headers.get('Content-Disposition');
  assert.match(attachment, /^attachment/);
  assert.equal(decodeURIComponent(attachment.match(/filename\*=UTF-8''([^;]+)/i)[1]), name);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  const invalidRange = await request(fileUrl + '/download', {
    cookie, range: 'bytes=' + bytes.length + '-',
  });
  assert.equal(invalidRange.status, 416);
  assert.match(invalidRange.headers.get('Content-Type'), /^application\/json\b/);
  assert.equal(invalidRange.headers.get('Content-Disposition'), null);
  assert.equal(invalidRange.headers.get('Content-Range'), 'bytes */' + bytes.length);
  assert.equal((await invalidRange.json()).success, false);
  assert.equal((await request(fileUrl + '/download', { cookie: secondCookie })).status, 404);
  assert.equal((await request(fileUrl, { method: 'DELETE', cookie: secondCookie })).status, 404);

  const tooLarge = await request('/api/files', {
    method: 'POST', cookie, body: uploadBody('large.txt', Buffer.alloc(4097)),
  });
  assert.equal(tooLarge.status, 413);
  const unsupported = await request('/api/files', {
    method: 'POST', cookie, body: uploadBody('unsupported.exe', Buffer.from('fixture')),
  });
  assert.equal(unsupported.status, 415);
  const twoFiles = uploadBody('first.txt', Buffer.from('first'));
  twoFiles.append('file', new Blob(['second'], { type: 'text/plain' }), 'second.txt');
  assert.equal((await request('/api/files', { method: 'POST', cookie, body: twoFiles })).status, 400);
  assert.deepEqual(await fs.readdir(config.tempPath), []);
  assert.equal((await fs.readdir(config.storagePath)).length, 1);

  assert.equal((await request(fileUrl, { method: 'DELETE', cookie })).status, 204);
  assert.deepEqual((await (await request('/api/files', { cookie })).json()).files, []);
  assert.deepEqual(await fs.readdir(config.storagePath), []);
  assert.equal((await request(fileUrl + '/download', { cookie })).status, 404);

  const [first, second, other] = await Promise.all([
    request('/api/files', { method: 'POST', cookie, body: uploadBody('first.txt', Buffer.alloc(3072)) }),
    request('/api/files', { method: 'POST', cookie, body: uploadBody('second.txt', Buffer.alloc(3072)) }),
    request('/api/files', { method: 'POST', cookie: secondCookie, body: uploadBody('other.txt', Buffer.alloc(3072)) }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [201, 413]);
  assert.equal(other.status, 201);
  const rejection = first.status === 413 ? first : second;
  const accepted = first.status === 201 ? first : second;
  assert.match((await rejection.json()).message, /account storage quota/);
  const acceptedFile = (await accepted.json()).file;
  const otherFile = (await other.json()).file;
  const rejectedName = first.status === 413 ? 'first.txt' : 'second.txt';
  const records = await connection.db.collection('files').find().toArray();
  assert.equal(records.length, 2);
  assert.ok(records.every(record => record.name !== rejectedName && !record.uploadState));
  assert.deepEqual((await fs.readdir(config.storagePath)).sort(), records.map(record => record.storageKey).sort());
  assert.deepEqual(await fs.readdir(config.tempPath), []);
  assert.deepEqual((await (await request('/api/files', { cookie })).json()).files, [acceptedFile]);
  assert.deepEqual((await (await request('/api/files', { cookie: secondCookie })).json()).files, [otherFile]);
  assert.equal((await request('/api/files/' + acceptedFile.id, { method: 'DELETE', cookie })).status, 204);
  assert.equal((await request('/api/files/' + otherFile.id, { method: 'DELETE', cookie: secondCookie })).status, 204);
  assert.equal(await connection.db.collection('files').countDocuments(), 0);
  assert.deepEqual(await fs.readdir(config.storagePath), []);

  assert.equal((await request('/api/auth/logout', { method: 'POST', cookie })).status, 204);
  assert.equal((await request('/api/files', { cookie })).status, 401);
});

test('production binds beyond loopback and sends a Secure session cookie', async t => {
  const { start } = await createFixture(t, { NODE_ENV: 'production' });
  const running = await start();
  assert.equal(running.server.address().address, '0.0.0.0');
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'FileServer' },
    body: JSON.stringify({ email: 'production@example.test', password: 'Test password 2026!' }),
  };
  assert.equal((await fetch(base + '/api/auth/register', options)).status, 201);
  const login = await fetch(base + '/api/auth/login', options);
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /; Secure(?:;|$)/i);
});

test('a stored file retains its exact bytes after restarting the app', async t => {
  const { start, config } = await createFixture(t, { NODE_ENV: 'production' });
  const first = await start();
  const base = 'http://127.0.0.1:' + first.server.address().port;
  const mutation = { 'X-Requested-With': 'FileServer' };
  const credentials = {
    method: 'POST',
    headers: { ...mutation, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'restart@example.test', password: 'Synthetic password 2026!' }),
  };
  assert.equal((await fetch(base + '/api/auth/register', credentials)).status, 201);
  const login = await fetch(base + '/api/auth/login', credentials);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const bytes = Buffer.from([0, 4, 2, 255, 23]);
  const uploaded = await fetch(base + '/api/files', {
    method: 'POST',
    headers: { ...mutation, Cookie: cookie },
    body: uploadBody('Restart fixture.txt', bytes),
  });
  assert.equal(uploaded.status, 201);
  const { file } = await uploaded.json();
  await first.close();

  const restarted = await start();
  const reopened = 'http://127.0.0.1:' + restarted.server.address().port;
  assert.equal((await fetch(reopened + '/ready')).status, 200);
  const restored = await fetch(reopened + '/api/files/' + file.id + '/download', { headers: { Cookie: cookie } });
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  assert.deepEqual(await fs.readdir(config.tempPath), []);
});

test('staging rejects excess work, releases interrupted slots and drains a slow upload on shutdown', { timeout: 18000 }, async t => {
  const { config, connection, start } = await createFixture(t, { MAX_STAGED_UPLOAD_BYTES: '4097' });
  const running = await start();
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const mutation = { 'X-Requested-With': 'FileServer' };
  const credentials = {
    method: 'POST',
    headers: { ...mutation, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'staging@example.test', password: 'Synthetic password 2026!' }),
  };
  assert.equal((await fetch(base + '/api/auth/register', credentials)).status, 201);
  const login = await fetch(base + '/api/auth/login', credentials);
  assert.equal(login.status, 200);
  const headers = { ...mutation, Cookie: login.headers.get('set-cookie').split(';')[0] };

  async function waitForStages(count) {
    const deadline = Date.now() + 4000;
    while ((await fs.readdir(config.tempPath)).length !== count) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for staging state.');
      await delay(25);
    }
  }
  function startSlowUpload() {
    const request = http.request(base + '/api/files', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'multipart/form-data; boundary=fixture', 'Content-Length': '250' },
    });
    request.on('error', () => {});
    t.after(() => request.destroy());
    request.write('--fixture\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\n' + 'x'.repeat(32));
    return request;
  }
  const upload = name => fetch(base + '/api/files', { method: 'POST', headers, body: uploadBody(name, Buffer.from('sample')) });

  const interrupted = startSlowUpload();
  await waitForStages(1);
  const busy = await upload('busy.txt');
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '5');
  assert.match((await busy.json()).message, /Temporary upload storage is busy/);
  interrupted.destroy();
  await waitForStages(0);
  assert.equal((await upload('rejected.exe')).status, 415);
  assert.equal((await upload('complete.txt')).status, 201);
  assert.equal(await connection.db.collection('files').countDocuments(), 1);

  const slow = startSlowUpload();
  const closed = new Promise(resolve => slow.once('close', resolve));
  await waitForStages(1);
  const started = Date.now();
  const shutdown = running.close();
  assert.equal(running.close(), shutdown);
  await shutdown;
  await closed;
  assert.ok(Date.now() - started < 10000, 'Shutdown exceeded its documented deadline.');
  assert.equal(running.server.listening, false);
  await waitForStages(0);
});
