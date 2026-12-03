const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');
const { createFixture } = require('./fixture');

function cursor(button) {
  return button.evaluate(element => getComputedStyle(element).cursor);
}

async function launchFixtureBrowser(t) {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  return browser;
}

test('history loads stable pages even when records have the same timestamp', { timeout: 25000 }, async t => {
  const { connection, start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage();
  const headers = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'history-pagination@example.test', password: require('node:crypto').randomUUID() };
  assert.equal((await page.request.post(base + '/api/auth/register', { headers, data })).status(), 201);
  assert.equal((await page.request.post(base + '/api/auth/login', { headers, data })).status(), 200);
  const owner = (await connection.db.collection('users').findOne({ email: data.email }))._id;
  const createdAt = new Date();
  const records = Array.from({ length: 43 }, (_, index) => ({
    owner, tokenHash: 'history-fixture-' + index, createdAt, expiresAt: new Date(Date.now() + 3600000),
    manifest: [], verifiedFileIds: [], receipt: { recipientName: 'Fixture ' + index, confirmedAt: createdAt },
  }));
  await connection.db.collection('handoffs').insertMany(records);
  assert.equal((await page.request.get(base + '/api/handoffs?before=invalid')).status(), 400);
  await page.goto(base);
  const older = page.getByRole('button', { name: 'Load older handoffs' });
  const names = page.locator('#handoff-list > li').getByText(/^Recipient-entered name: Fixture/);
  await older.waitFor();
  assert.equal(await names.count(), 20);
  await page.route('**/api/handoffs?before=*', route => route.fulfill({ status: 503 }), { times: 1 });
  await older.press('Enter');
  await page.getByText('Could not load older handoffs. Try again.').waitFor();
  assert.equal(await names.count(), 20);
  await older.press('Enter');
  await names.nth(39).waitFor();
  await older.press('Enter');
  await older.waitFor({ state: 'hidden' });
  assert.deepEqual((await names.allTextContents()).map(line => +/Fixture (\d+)/.exec(line)[1]),
    Array.from({ length: 43 }, (_, index) => 42 - index));
});

test('a 200 MiB handoff admits two 100 MiB files and verifies one at a time', { timeout: 60000 }, async t => {
  const fileSize = 100 * 1024 * 1024;
  const { config, connection, start } = await createFixture(t, { MAX_FILE_SIZE: String(fileSize) });
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const browser = await launchFixtureBrowser(t);
  const sender = await browser.newPage();
  const recipient = await browser.newPage();
  const headers = { 'X-Requested-With': 'FileServer' };
  const { createHash, randomUUID } = require('node:crypto');
  const data = { email: 'large-fixture@example.test', password: randomUUID() };
  assert.equal((await sender.request.post(base + '/api/auth/register', { headers, data })).status(), 201);
  assert.equal((await sender.request.post(base + '/api/auth/login', { headers, data })).status(), 200);
  const owner = (await connection.db.collection('users').findOne({ email: data.email }))._id;
  const records = [['Large A.txt', fileSize], ['Large B.txt', fileSize], ['Extra.txt', 1]]
    .map(([name, size]) => ({ name, size, owner, storageKey: randomUUID(), deleting: false, createdAt: new Date() }));
  for (const file of records) {
    const stored = await fs.open(path.join(config.storagePath, file.storageKey), 'wx');
    try {
      await stored.truncate(file.size);
    } finally {
      await stored.close();
    }
  }
  await connection.db.collection('files').insertMany(records);
  const fileIds = records.map(file => String(file._id));
  const issue = ids => sender.request.post(base + '/api/handoffs', {
    headers, data: { fileIds: ids, expiresInHours: 1 },
  });
  const tooLarge = await issue(fileIds);
  assert.equal(tooLarge.status(), 413);
  assert.match((await tooLarge.json()).message, /200 MiB/);
  assert.equal(await connection.db.collection('handoffs').countDocuments(), 0);
  const started = Date.now();
  const created = await issue(fileIds.slice(0, 2));
  assert.equal(created.status(), 201);
  t.diagnostic('200 MiB creation: ' + (Date.now() - started) + ' ms on the loopback fixture');
  const { token } = await created.json();
  await recipient.goto(base);
  await recipient.evaluate(fragment => { location.assign('/receive.html#' + fragment); }, token);
  const first = recipient.getByRole('button', { name: 'Download Large A.txt' });
  const second = recipient.getByRole('button', { name: 'Download Large B.txt' });
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  let downloads = 0;
  await recipient.route('**/api/receive/files/*/download', async route => {
    if (++downloads === 1) {
      requested.resolve();
      await release.promise;
      return route.abort();
    }
    return route.continue();
  });
  try {
    await first.click();
    await requested.promise;
    await recipient.getByText(/Wait for this file to finish verifying/).waitFor();
    assert.equal(await second.isDisabled(), true);
    await second.evaluate(button => button.click());
    assert.equal(downloads, 1);
  } finally {
    release.resolve();
  }
  const retry = recipient.getByRole('button', { name: 'Retry download Large A.txt' });
  await retry.waitFor();
  assert.equal(await second.isEnabled(), true);
  const [saved] = await Promise.all([recipient.waitForEvent('download'), retry.press('Enter')]);
  await recipient.getByText('1 of 2 verified').waitFor();
  assert.equal((await fs.stat(await saved.path())).size, fileSize);
  const digest = createHash('sha256');
  const input = require('node:fs').createReadStream(await saved.path());
  for await (const chunk of input) digest.update(chunk);
  const expected = createHash('sha256');
  const zeroes = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 100; i++) expected.update(zeroes);
  assert.ok(digest.digest('hex') === expected.digest('hex'));
  assert.equal(await recipient.getByRole('button', { name: 'Confirm receipt' }).isDisabled(), true);
});

test('the same private link shares verification and explains the receipt in both views', { timeout: 30000 }, async t => {
  const { start, connection } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const browser = await launchFixtureBrowser(t);
  const sender = await browser.newPage();
  const verifier = await browser.newPage();
  const confirmer = await browser.newPage();
  const mutation = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'receipt-meaning@example.test', password: require('node:crypto').randomUUID() };
  assert.equal((await sender.request.post(base + '/api/auth/register', { headers: mutation, data })).status(), 201);
  assert.equal((await sender.request.post(base + '/api/auth/login', { headers: mutation, data })).status(), 200);
  await sender.goto(base);
  await sender.getByText('Choose a file to get started.').waitFor();
  const bytes = Buffer.from('Receipt semantics fixture');
  await sender.locator('#file-input').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: bytes });
  await sender.getByRole('checkbox', { name: 'Select fixture.txt for handoff' }).check();
  await sender.getByRole('button', { name: 'Create handoff link' }).click();
  const link = sender.getByLabel('Recipient link');
  await link.waitFor();
  const hash = new URL(await link.inputValue()).hash;
  async function openHandoff(page) {
    await page.goto(base);
    await page.evaluate(fragment => { location.assign('/receive.html' + fragment); }, hash);
  }

  await openHandoff(verifier);
  await verifier.getByText('0 of 1 verified').waitFor();
  const [download] = await Promise.all([
    verifier.waitForEvent('download'), verifier.getByRole('button', { name: 'Download fixture.txt' }).click(),
  ]);
  assert.deepEqual(await fs.readFile(await download.path()), bytes);
  let confirmerDownloads = 0;
  confirmer.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/download')) confirmerDownloads++;
  });
  await openHandoff(confirmer);
  await confirmer.getByText('1 of 1 verified').waitFor();
  const meaning = /Anyone using this link shares the same verification progress.*revision.*name entered by whoever confirms/;
  const name = confirmer.getByLabel('Recipient-entered name');
  await confirmer.locator('#receipt-meaning').filter({ hasText: meaning }).waitFor();
  assert.equal(await name.getAttribute('aria-describedby'), 'receipt-meaning');
  await name.fill('Independent fixture confirmer');
  await confirmer.getByRole('button', { name: 'Confirm receipt' }).press('Enter');
  await confirmer.locator('#receipt-details').filter({ hasText: /Independent fixture confirmer.*Revision 1/ }).waitFor();
  assert.equal(await confirmer.locator('#receipt-meaning').isVisible(), true);
  assert.equal(confirmerDownloads, 0);

  await sender.getByRole('button', { name: 'Refresh handoffs' }).click();
  const row = sender.locator('#handoff-list li').filter({ hasText: 'Independent fixture confirmer' });
  await row.getByText(meaning).waitFor();
  assert.equal(await row.locator('time').getAttribute('datetime'),
    await confirmer.locator('#receipt-details time').getAttribute('datetime'));
  assert.equal(await connection.db.collection('handoffs').countDocuments({ receipt: { $ne: null } }), 1);
});

test('account views keep demo separate and recover from failed automatic sign-in after registration', { timeout: 30000 }, async t => {
  const { start, connection } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage({ viewport: { width: 320, height: 800 } });
  const panel = page.locator('#auth-panel');
  const email = page.getByLabel('Email address');
  const password = page.getByLabel('Password', { exact: true });
  const mode = page.locator('#auth-switch');
  const submit = page.locator('#auth-submit');
  await page.goto(base);
  await mode.waitFor();
  async function checkTabOrder() {
    assert.equal(await page.locator('a[href="/demo"]').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', { name: 'File Server' }).focus();
    for (const id of ['email', 'password', 'auth-submit', 'auth-switch']) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), id);
    }
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.closest('#auth-panel') === null), true);
  }
  await checkTabOrder();
  await mode.press('Enter');
  await panel.getByRole('heading', { name: 'Create account' }).waitFor();
  await checkTabOrder();

  const loginStarted = Promise.withResolvers();
  const releaseLogin = Promise.withResolvers();
  let signups = 0;
  let logins = 0;
  page.on('request', req => {
    if (req.url() === base + '/api/auth/register') signups++;
    if (req.url() === base + '/api/auth/login') logins++;
  });
  await page.route(base + '/api/auth/login', async route => {
    loginStarted.resolve();
    await releaseLogin.promise;
    await route.fulfill({ status: 503, json: { message: 'Fixture sign-in unavailable.' } });
  }, { times: 1 });
  const secret = require('node:crypto').randomUUID();
  await email.fill('New-Account@example.test');
  await password.fill(secret);
  try {
    await submit.press('Enter');
    await loginStarted.promise;
    await panel.getByText('Signing in…').waitFor();
    assert.equal(await submit.isDisabled(), true);
    await page.locator('#auth-form').evaluate(form => form.requestSubmit());
  } finally {
    releaseLogin.resolve();
  }
  await panel.getByText(/Your account was created\. Automatic sign-in failed/).waitFor();
  assert.equal(signups, 1);
  assert.equal(logins, 1);
  assert.equal(await connection.db.collection('users').countDocuments(), 1);
  assert.equal(await email.inputValue(), 'new-account@example.test');
  assert.equal((await password.inputValue()).length, 0);
  assert.equal(await password.evaluate(input => input === document.activeElement), true);
  assert.equal(await submit.isEnabled(), true);
  assert.equal(await mode.isEnabled(), true);
  await password.fill(secret);
  await submit.press('Enter');
  await page.getByRole('heading', { name: 'Your files' }).waitFor();
  assert.equal(signups, 1);
  assert.equal(logins, 2);
});

test('registration availability can be retried after malformed metadata and an outage', { timeout: 20000 }, async t => {
  const { start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage();
  let requests = 0;
  await page.route(base + '/api', route => {
    requests++;
    if (requests === 1) return route.fulfill({ json: { registrationOpen: 'unknown' } });
    if (requests === 2) return route.fulfill({ status: 503 });
    return route.continue();
  });
  await page.goto(base);
  const retry = page.getByRole('button', { name: 'Retry account availability' });
  const mode = page.locator('#auth-switch');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.getByText(/Could not check whether account creation is available/).waitFor();
    assert.equal(await mode.isHidden(), true);
    assert.equal(await page.locator('#auth-submit').isEnabled(), true);
    const response = page.waitForResponse(result => result.url() === base + '/api');
    await retry.press('Enter');
    await response;
  }
  await mode.waitFor();
  assert.equal(await retry.isHidden(), true);
  assert.equal(await mode.evaluate(button => button === document.activeElement), true);
  assert.equal(requests, 3);
});

test('a malformed file-list response stays in the workspace and can be retried', { timeout: 20000 }, async t => {
  const { start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage();
  const headers = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'file-list-recovery@example.test', password: require('node:crypto').randomUUID() };
  assert.equal((await page.request.post(base + '/api/auth/register', { headers, data })).status(), 201);
  assert.equal((await page.request.post(base + '/api/auth/login', { headers, data })).status(), 200);
  await page.route(base + '/api/files', route => route.fulfill({ contentType: 'text/html', body: '<p>Fallback</p>' }), { times: 1 });
  await page.goto(base);
  await page.getByText('The server returned an invalid file list. Retry the file list.').waitFor();
  assert.equal(await page.locator('#auth-panel').isHidden(), true);
  assert.equal(await page.getByRole('heading', { name: 'Your files' }).isVisible(), true);
  await page.getByRole('button', { name: 'Retry file list' }).click();
  await page.getByText('Choose a file to get started.').waitFor();
});

test('first-load retry reopens the same sample and terminal links stay closed', async t => {
  const { start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage();
  await page.goto(base + '/demo');
  await page.route(base + '/api/receive', route => route.fulfill({
    status: 503, json: { message: 'Temporary outage.' },
  }), { times: 1 });
  await page.getByRole('button', { name: 'Start sample handoff' }).click();
  await page.getByText('Temporary outage.').waitFor();
  const original = page.url();
  const retry = page.getByRole('button', { name: 'Retry loading handoff' });
  await retry.press('Enter');
  await page.getByText('0 of 3 verified').waitFor();
  assert.ok(original === page.url());
  assert.equal(await retry.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'checklist-title');
  for (const code of [404, 410]) {
    await page.route(base + '/api/receive', route => route.fulfill({
      status: code, json: { message: 'Link unavailable.' },
    }), { times: 1 });
    await page.reload();
    await page.getByText('Link unavailable.').waitFor();
    assert.equal(await retry.isVisible(), false);
  }
});

test('a browser without checksum support explains how to verify before downloading', async t => {
  const { start } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const page = await (await launchFixtureBrowser(t)).newPage();
  await page.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
  let transfers = 0;
  page.on('request', request => { if (/\/(download|verify)$/.test(new URL(request.url()).pathname)) transfers++; });
  await page.goto(base + '/demo');
  await page.getByRole('button', { name: 'Start sample handoff' }).click();
  await page.getByText(/File verification needs browser checksum support.*HTTPS.*localhost/).waitFor();
  const download = page.getByRole('button', { name: 'Download Reviewer notes.txt', exact: true });
  assert.equal(await download.isDisabled(), true);
  await download.evaluate(button => button.click());
  await page.getByLabel('Recipient-entered name').fill('Reviewer');
  assert.equal(await page.getByRole('button', { name: 'Confirm receipt' }).isDisabled(), true);
  assert.equal(transfers, 0);
});

test('a lost upload response reconciles the exact operation across tabs with same-name files', { timeout: 30000 }, async t => {
  const { start, connection } = await createFixture(t);
  const base = 'http://127.0.0.1:' + (await start()).server.address().port;
  const context = await (await launchFixtureBrowser(t)).newContext();
  const page = await context.newPage();
  const otherTab = await context.newPage();
  const headers = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'upload-recovery@example.test', password: require('node:crypto').randomUUID() };
  assert.equal((await context.request.post(base + '/api/auth/register', { headers, data })).status(), 201);
  assert.equal((await context.request.post(base + '/api/auth/login', { headers, data })).status(), 200);
  for (const tab of [page, otherTab]) {
    await tab.goto(base);
    await tab.locator('#file-empty').waitFor();
  }
  const endpoint = base + '/api/files';
  const select = (tab, bytes) => tab.locator('#file-input').setInputFiles({
    name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from(bytes),
  });
  async function interruptUpload(commits, otherBytes, expectedCount) {
    const intercepted = Promise.withResolvers();
    const disconnect = Promise.withResolvers();
    const hold = async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const operationId = route.request().headers()['x-upload-operation-id'];
      const response = commits ? await route.fetch() : undefined;
      intercepted.resolve({ operationId, response });
      await disconnect.promise;
      await route.abort('connectionreset');
    };
    await page.route(endpoint, hold);
    try {
      await select(page, 'first');
      const result = await intercepted.promise;
      await select(otherTab, otherBytes);
      await otherTab.getByText(expectedCount + ' files', { exact: true }).waitFor();
      return result;
    } finally {
      disconnect.resolve();
    }
  }
  const committed = await interruptUpload(true, 'other', 2);
  await page.getByText(/Upload confirmed in Stored files/).waitFor();
  await page.unroute(endpoint);
  assert.equal(committed.response.status(), 201);
  const { file } = await committed.response.json();
  assert.equal(file.uploadOperationId, committed.operationId);
  const fetched = await context.request.get(endpoint + '/' + file.id + '/download');
  assert.equal(await fetched.text(), 'first');
  const files = connection.db.collection('files');
  assert.equal(await files.countDocuments({ name: 'report.txt', size: 5 }), 2);

  const interrupted = await interruptUpload(false, 'third', 3);
  await page.getByText(/Upload outcome unknown/).waitFor();
  assert.equal(await files.countDocuments({ uploadOperationId: interrupted.operationId }), 0);
  assert.equal(await files.countDocuments({ name: 'report.txt', size: 5 }), 3);
  assert.equal(await page.getByText(/Upload confirmed in Stored files/).isVisible(), false);
});

test('closing registration keeps existing sign-in and the public demo available', async t => {
  const fixture = await createFixture(t);
  const setup = await fixture.start();
  const headers = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'existing@example.test', password: require('node:crypto').randomUUID() };
  const page = await (await launchFixtureBrowser(t)).newPage();
  const registered = await page.request.post('http://127.0.0.1:' + setup.server.address().port + '/api/auth/register', { headers, data });
  assert.equal(registered.status(), 201);
  await setup.close();
  fixture.config.allowRegistration = false;
  const base = 'http://127.0.0.1:' + (await fixture.start()).server.address().port;
  await page.goto(base);
  await page.getByText(/Account creation is closed/).waitFor();
  assert.equal(await page.locator('#auth-switch').isHidden(), true);
  assert.equal(await page.locator('a[href="/demo"]').count(), 0);
  await page.goto(base + '/demo');
  await page.getByRole('button', { name: 'Start sample handoff' }).click();
  await page.getByText('0 of 3 verified').waitFor();
  await page.goto(base);
  await page.getByLabel('Email address').fill(data.email);
  await page.getByLabel('Password', { exact: true }).fill(data.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Your files' }).waitFor();
});

test('selecting a stored PDF enables handoff creation and a rejected attempt can be retried', { timeout: 60000 }, async t => {
  const { connection, start } = await createFixture(t);
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const owner = await browser.newContext({ viewport: { width: 320, height: 800 } });
  const guest = await browser.newContext({ acceptDownloads: true });
  const sender = await owner.newPage();
  const recipient = await guest.newPage();
  sender.setDefaultTimeout(10000);
  recipient.setDefaultTimeout(10000);
  const name = 'Synthetic inspection.pdf';
  let pdf = '%PDF-1.4\n';
  const objects = [
    '<</Type /Catalog /Pages 2 0 R>>',
    '<</Type /Pages /Count 1 /Kids [3 0 R]>>',
    '<</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200]>>',
  ];
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 4\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<</Size 4 /Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
  const bytes = Buffer.from(pdf, 'ascii');

  await sender.goto(base);
  await sender.getByRole('button', { name: 'Create an account' }).click();
  await sender.getByLabel('Email address').fill('selection-fixture@example.test');
  await sender.getByLabel('Password', { exact: true }).fill('Synthetic password 2026!');
  await sender.getByRole('button', { name: 'Create account', exact: true }).click();
  await sender.getByText('Choose a file to get started.', { exact: true }).waitFor();
  await sender.getByText('No handoffs yet.', { exact: true }).waitFor();
  await sender.locator('#file-input').setInputFiles({ name, mimeType: 'application/pdf', buffer: bytes });
  const checkbox = sender.getByRole('checkbox', { name: 'Select ' + name + ' for handoff' });
  const create = sender.getByRole('button', { name: 'Create handoff link' });
  const selectHint = sender.getByText('Select at least one file to create a handoff link.', { exact: true });
  await checkbox.waitFor();
  await sender.getByText('Tick the boxes beside the files you want to share.', { exact: true }).waitFor();
  await selectHint.waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(await cursor(create), 'default');
  assert.ok(await sender.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await sender.getByText(name, { exact: true }).click();
  await sender.getByText('1 selected', { exact: true }).waitFor();
  assert.equal(await create.isEnabled(), true);
  assert.equal(await cursor(create), 'pointer');
  await checkbox.uncheck();
  await selectHint.waitFor();
  assert.equal(await create.isDisabled(), true);
  await sender.getByRole('button', { name: 'Choose files' }).focus();
  await sender.keyboard.press('Tab');
  assert.equal(await checkbox.evaluate(element => element === document.activeElement), true);
  await sender.keyboard.press('Space');
  assert.equal(await create.isEnabled(), true);

  const received = Promise.withResolvers();
  const respond = Promise.withResolvers();
  let attempts = 0;
  const historyStarted = Promise.withResolvers();
  const releaseHistory = Promise.withResolvers();
  let holdHistory = true;
  await sender.route('**/api/handoffs', async route => {
    if (route.request().method() === 'GET' && holdHistory) {
      holdHistory = false;
      historyStarted.resolve();
      await releaseHistory.promise;
      return route.fulfill({ status: 503, json: { message: 'History unavailable.' } });
    }
    if (route.request().method() !== 'POST') return route.continue();
    attempts++;
    if (attempts !== 1) return route.continue();
    received.resolve();
    await respond.promise;
    await route.fulfill({ status: 503, json: { message: 'Handoff creation is temporarily unavailable. Try again.' } });
  });
  await sender.getByLabel('Link expires in').selectOption('1');
  try {
    await create.press('Enter');
    await received.promise;
    await sender.getByText('Creating link…', { exact: true }).waitFor();
    assert.equal(await create.isDisabled(), true);
    assert.equal(await cursor(create), 'wait');
    await sender.locator('#handoff-form').evaluate(form => form.requestSubmit());
    assert.equal(attempts, 1);
  } finally {
    respond.resolve();
  }
  await sender.getByText('Handoff creation is temporarily unavailable. Try again.', { exact: true }).waitFor();
  assert.equal(await create.isEnabled(), true);
  assert.equal(await cursor(create), 'pointer');
  const [created] = await Promise.all([
    sender.waitForResponse(response => response.url() === base + '/api/handoffs' && response.request().method() === 'POST'),
    create.click(),
  ]);
  assert.equal(created.status(), 201);
  assert.equal(created.request().postDataJSON().expiresInHours, 1);
  assert.equal(attempts, 2);
  assert.equal(await connection.db.collection('handoffs').countDocuments(), 1);
  const link = sender.getByLabel('Recipient link');
  try {
    await historyStarted.promise;
    await link.waitFor();
    await sender.getByText('Refreshing handoff history…', { exact: true }).waitFor();
    assert.equal(await create.isEnabled(), true);
    assert.equal(await cursor(create), 'pointer');
    assert.equal(await sender.getByRole('button', { name: 'Copy link' }).isEnabled(), true);
  } finally {
    releaseHistory.resolve();
  }
  await sender.getByText('Could not refresh handoff history. Use Refresh handoffs to retry.').waitFor();
  await sender.getByText('Link created. Copy it before leaving this page.').waitFor();
  await sender.getByRole('button', { name: 'Refresh handoffs' }).click();
  await sender.locator('#handoff-list li').first().waitFor();
  // Keep the token out of failure diagnostics by opening it inside the guest page.
  const fragment = new URL(await link.inputValue()).hash;
  await recipient.goto(base);
  await recipient.evaluate(hash => { location.assign('/receive.html' + hash); }, fragment);
  await recipient.getByText('0 of 1 verified', { exact: true }).waitFor();
  await recipient.getByText('Download and verify the file before confirming receipt.', { exact: true }).waitFor();
  assert.deepEqual(await guest.cookies(), []);
  const [download] = await Promise.all([
    recipient.waitForEvent('download'),
    recipient.getByRole('button', { name: 'Download ' + name, exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), name);
  assert.deepEqual(await fs.readFile(await download.path()), bytes);
  await recipient.getByText('1 of 1 verified', { exact: true }).waitFor();
  await recipient.getByLabel('Recipient-entered name').fill('PDF fixture reviewer');
  await recipient.getByRole('button', { name: 'Confirm receipt' }).press('Enter');
  const recipientReceipt = recipient.locator('#receipt-details');
  await recipient.getByRole('heading', { name: 'Receipt confirmed' }).waitFor();
  await sender.getByRole('button', { name: 'Refresh handoffs' }).press('Enter');
  const ownerReceipt = sender.locator('#handoff-list').getByText(/^Recipient-entered name: PDF fixture reviewer/);
  await ownerReceipt.waitFor();
  assert.equal(await ownerReceipt.textContent(), await recipientReceipt.textContent());
  assert.equal(await ownerReceipt.locator('time').getAttribute('datetime'), await recipientReceipt.locator('time').getAttribute('datetime'));

  sender.once('dialog', dialog => dialog.accept());
  await sender.getByRole('button', { name: 'Delete ' + name, exact: true }).click();
  await sender.getByText('Choose a file to get started.', { exact: true }).waitFor();
  await selectHint.waitFor();
  assert.equal(await create.isDisabled(), true);
  await sender.getByText('1 shared file is unavailable.', { exact: true }).waitFor();
  assert.equal(await ownerReceipt.textContent(), await recipientReceipt.textContent());
});

test('sender recovers a committed link, clears old results and reconciles unavailable selections', { timeout: 60000 }, async t => {
  const { connection, start, config } = await createFixture(t);
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const owner = await browser.newContext();
  const headers = { 'X-Requested-With': 'FileServer' };
  const data = { email: 'sender-retry@example.test', password: require('node:crypto').randomUUID() };
  assert.equal((await owner.request.post(base + '/api/auth/register', { headers, data })).status(), 201);
  assert.equal((await owner.request.post(base + '/api/auth/login', { headers, data })).status(), 200);
  const page = await owner.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(base);
  await page.locator('#file-input').setInputFiles(['first.txt', 'second.txt'].map(name => ({
    name, mimeType: 'text/plain', buffer: Buffer.from(name),
  })));
  const select = name => page.getByRole('checkbox', { name: 'Select ' + name + ' for handoff' });
  const create = page.locator('#create-handoff');
  const link = page.locator('#handoff-link');
  await select('first.txt').check();
  await create.click();
  await link.waitFor();
  const original = await link.inputValue();
  await page.getByLabel('Link expires in').selectOption('1');
  assert.equal(await link.isHidden(), true);
  await create.click();
  await link.waitFor();
  await select('first.txt').uncheck();
  await select('second.txt').check();
  assert.equal(await link.isHidden(), true);

  // Two deliveries of one POST race at the server; neither response reaches the page.
  let replies;
  const endpoint = base + '/api/handoffs';
  await page.route(endpoint, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    replies = await Promise.all([route.fetch(), route.fetch()]);
    await route.abort('connectionreset');
  });
  await create.click();
  await page.getByText('Could not confirm link creation. Try Create handoff link again.').waitFor();
  assert.equal(await link.isHidden(), true);
  assert.equal(await link.inputValue(), '');
  assert.deepEqual(replies.map(reply => reply.status()).sort(), [200, 201]);
  const committed = await replies[0].json();
  await page.unroute(endpoint);
  await create.click();
  await link.waitFor();
  assert.ok(new URL(await link.inputValue()).hash.slice(1) === committed.token);
  const count = () => connection.db.collection('handoffs').countDocuments();
  assert.equal(await count(), 3);
  assert.match(await page.locator('#handoff-link-summary').textContent(), /second\.txt · Expires/);
  async function recipientFiles(token) {
    const response = await owner.request.get(base + '/api/receive', { headers: { 'X-Handoff-Token': token } });
    assert.equal(response.status(), 200);
    return (await response.json()).files.map(file => file.name);
  }
  assert.deepEqual(await recipientFiles(new URL(original).hash.slice(1)), ['first.txt']);
  assert.deepEqual(await recipientFiles(committed.token), ['second.txt']);
  await create.click();
  await link.waitFor();
  assert.ok(new URL(await link.inputValue()).hash.slice(1) !== committed.token);
  assert.equal(await count(), 4);

  await select('first.txt').check();
  const files = connection.db.collection('files');
  const first = await files.findOne({ name: 'first.txt' });
  await owner.request.delete(base + '/api/files/' + first._id, { headers });
  await create.click();
  await page.getByText(/Unavailable selections were removed/).waitFor();
  assert.equal(await select('first.txt').count(), 0);
  assert.equal(await select('second.txt').isChecked(), true);
  assert.equal(await create.isEnabled(), true);
  const second = await files.findOne({ name: 'second.txt' });
  const source = path.join(config.storagePath, second.storageKey);
  const parked = path.join(config.tempPath, second.storageKey);
  await fs.rename(source, parked);
  try {
    await create.click();
    await page.getByText(/stored copy of second\.txt is unavailable/).waitFor();
    assert.equal(await count(), 4);
    assert.equal(await link.isHidden(), true);
  } finally {
    await fs.rename(parked, source);
  }
  await create.click();
  await link.waitFor();
  assert.equal(await count(), 5);
});

test('the browser downloads exact bytes and handles stale files and deletion retries in place', { timeout: 60000 }, async t => {
  const { config, connection, start } = await createFixture(t, { NODE_ENV: 'development' });
  const running = await start();
  assert.equal(running.server.address().address, '127.0.0.1');
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(base);
  await page.getByRole('button', { name: 'Create an account', exact: true }).click();
  await page.getByLabel('Email address').fill('browser@example.test');
  await page.getByLabel('Password', { exact: true }).fill('Test password 2026!');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByText('Choose a file to get started.', { exact: true }).waitFor();

  function link(name) {
    return page.getByRole('link', { name: 'Download ' + name, exact: true });
  }

  async function upload(name, bytes) {
    await page.locator('#file-input').setInputFiles({ name, mimeType: 'text/plain', buffer: bytes });
    await link(name).waitFor();
  }

  async function deleteFile(name) {
    const confirmation = page.waitForEvent('dialog');
    const clicking = page.getByRole('button', { name: 'Delete ' + name, exact: true }).click();
    await (await confirmation).accept();
    await clicking;
  }

  const bytes = Buffer.concat([Buffer.from('Browser fixture'), Buffer.from([0, 255, 4])]);
  const name = 'Inspection résumé ✓.txt';
  await upload(name, bytes);
  await page.reload();
  const [download] = await Promise.all([page.waitForEvent('download'), link(name).click()]);
  assert.equal(download.suggestedFilename(), name);
  assert.deepEqual(await fs.readFile(await download.path()), bytes);
  await deleteFile(name);
  await page.getByText('Choose a file to get started.', { exact: true }).waitFor();

  const stale = 'removed-elsewhere.txt';
  await upload(stale, bytes);
  const removePath = (await link(stale).getAttribute('href')).replace('/download', '');
  const removed = await context.request.delete(base + removePath, { headers: { 'X-Requested-With': 'FileServer' } });
  assert.equal(removed.status(), 204);
  await link(stale).click();
  await page.getByText('File not found.', { exact: true }).waitFor();
  await page.getByText('Choose a file to get started.', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/');

  const retryName = 'retry.txt';
  await upload(retryName, bytes);
  const record = await connection.db.collection('files').findOne({ name: retryName });
  const filePath = path.join(config.storagePath, record.storageKey);
  const parked = path.join(config.tempPath, 'parked-fixture');
  await fs.rename(filePath, parked);
  const retry = page.getByRole('button', { name: 'Retry deletion of ' + retryName, exact: true });
  try {
    // A filesystem failure keeps the original file recoverable and exposes the retry control.
    await fs.mkdir(filePath);
    await deleteFile(retryName);
    await page.getByText('Deletion is pending. Use Retry deletion to try again.', { exact: true }).waitFor();
    await retry.waitFor();
  } finally {
    await fs.rmdir(filePath);
    await fs.rename(parked, filePath);
  }
  await retry.click();
  await page.getByText('Choose a file to get started.', { exact: true }).waitFor();
  assert.deepEqual(await fs.readdir(config.storagePath), []);
  assert.deepEqual(await fs.readdir(config.tempPath), []);
  assert.equal(await connection.db.collection('files').countDocuments(), 0);
});

test('the dashboard handles keyboard focus, batch uploads, and session changes', { timeout: 60000 }, async t => {
  const { connection, start } = await createFixture(t);
  const running = await start();
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const password = 'Synthetic password 2026!';
  const email = page.getByLabel('Email address');
  const passwordInput = page.getByLabel('Password', { exact: true });
  const status = page.locator('#file-status');
  const authStatus = page.locator('#auth-status');
  const choose = page.getByRole('button', { name: 'Choose files' });
  const empty = page.getByText('Choose a file to get started.', { exact: true });
  const filesRoute = '**/api/files';
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
  function check(name, found, expected) {
    assert.deepEqual(found, expected, name);
  }

  async function createAccount(address) {
    await page.getByRole('button', { name: 'Create an account', exact: true }).click();
    await email.fill(address);
    await passwordInput.fill(password);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await page.getByRole('heading', { name: 'Your files', exact: true }).waitFor();
  }

  await page.goto(base);
  await email.fill('invalid');
  await passwordInput.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  assert.equal(await email.evaluate(input => input.validity.typeMismatch), true);
  await email.fill('first-phase2@example.test');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await authStatus.getByText('Email or password is incorrect.').waitFor();
  check('P2-04 failed sign-in focus', await focused(), 'password');

  // Hold the first listing to inspect the dashboard before the response arrives.
  const listingStarted = Promise.withResolvers();
  const allowListing = Promise.withResolvers();
  const holdListing = async route => {
    listingStarted.resolve();
    await allowListing.promise;
    await route.continue();
  };
  await page.route(filesRoute, holdListing, { times: 1 });
  try {
    await createAccount('first-phase2@example.test');
    await listingStarted.promise;
    check('P2-05 loading visible', await page.getByText('Loading files…', { exact: true }).isVisible(), true);
  } finally {
    allowListing.resolve();
  }
  await empty.waitFor();

  // An initial list failure is recoverable without reloading the whole page.
  await page.route(filesRoute, route => route.fulfill({ status: 503, json: { message: 'Listing unavailable.' } }), { times: 1 });
  await page.reload();
  const retry = page.getByRole('button', { name: 'Retry file list' });
  await page.getByText('Listing unavailable.', { exact: true }).waitFor();
  check('P2-05 listing retry visible', await retry.isVisible(), true);
  await retry.click();
  await empty.waitFor();

  const uploadRequest = Promise.withResolvers();
  const allowUpload = Promise.withResolvers();
  const interceptUpload = async route => {
    if (route.request().method() === 'POST') {
      uploadRequest.resolve();
      await allowUpload.promise;
    }
    await route.continue();
  };
  await page.route(filesRoute, interceptUpload);
  try {
    const chooserEvent = page.waitForEvent('filechooser');
    await choose.press('Enter');
    const chooser = await chooserEvent;
    await chooser.setFiles([
      { name: 'good.txt', mimeType: 'text/plain', buffer: Buffer.from('test') },
      { name: 'oversized.txt', mimeType: 'text/plain', buffer: Buffer.alloc(4097) },
      { name: 'unsupported.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('test') },
    ]);
    await uploadRequest.promise;
    assert.ok(await page.locator('#upload-progress').isVisible());
  } finally {
    allowUpload.resolve();
  }
  await status.getByText(/Uploaded 1 file/).waitFor();
  const message = await status.textContent();
  assert.match(message, /oversized\.txt exceeds the upload size limit/);
  assert.match(message, /unsupported\.exe: This file type is not supported/);
  await page.locator('#upload-progress').waitFor({ state: 'hidden' });
  check('P2-06 picker focus after upload', await focused(), 'choose-files');
  await page.unroute(filesRoute, interceptUpload);

  const deleteGood = page.getByRole('button', { name: 'Delete good.txt', exact: true });
  page.once('dialog', dialog => dialog.dismiss());
  await deleteGood.press('Enter');
  assert.ok(await deleteGood.isVisible());
  const longName = 'a'.repeat(200) + '.txt';
  await page.locator('#upload-zone').evaluate((zone, name) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['drop'], name, { type: 'text/plain' }));
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, longName);
  await page.getByText(longName, { exact: true }).waitFor();
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const button = page.getByRole('button', { name: 'Delete ' + longName, exact: true });
    const [actionBounds, cardBounds] = await Promise.all([button.boundingBox(), page.locator('.file-card').boundingBox()]);
    assert.ok(actionBounds.x + actionBounds.width <= cardBounds.x + cardBounds.width);
  }
  page.once('dialog', dialog => dialog.accept());
  await deleteGood.press('Enter');
  await deleteGood.waitFor({ state: 'detached' });
  check('P2-06 focus after deleting a row', await focused(), 'choose-files');

  // Keep an authenticated response in flight while switching to a new account.
  const oldResponse = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  const responseDelivered = Promise.withResolvers();
  await page.route(filesRoute, async route => {
    const response = await route.fetch();
    oldResponse.resolve();
    await releaseOld.promise;
    await route.fulfill({ response });
    responseDelivered.resolve();
  }, { times: 1 });
  try {
    await page.reload();
    await oldResponse.promise;
    await page.getByRole('button', { name: 'Sign out' }).click();
    await authStatus.getByText('Signed out.').waitFor();
    await createAccount('second-phase2@example.test');
    await empty.waitFor();
  } finally {
    releaseOld.resolve();
  }
  await responseDelivered.promise;
  await page.waitForLoadState('networkidle');
  check('P2-07 previous account file visible after switching', await page.getByText(longName, { exact: true }).isVisible(), false);

  await connection.db.collection('sessions').updateMany({}, { $set: { expiresAt: new Date(0) } });
  await page.locator('#file-input').setInputFiles({ name: 'expired.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  await authStatus.getByText('Your session ended. Sign in to continue.', { exact: true }).waitFor();
  check('P2-04 expired session focus', await focused(), 'email');
  assert.equal(await connection.db.collection('files').countDocuments({ name: 'expired.txt' }), 0);

  await email.fill('second-phase2@example.test');
  await passwordInput.fill(password);
  await passwordInput.press('Enter');
  await empty.waitFor();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await authStatus.getByText('Signed out.', { exact: true }).waitFor();
});

test('a separate browser verifies a three-file handoff, retries one file, and records one receipt', { timeout: 60000 }, async t => {
  const { connection, start } = await createFixture(t);
  const running = await start();
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const senderContext = await browser.newContext({ viewport: { width: 320, height: 800 } });
  const recipientContext = await browser.newContext({ viewport: { width: 320, height: 800 }, acceptDownloads: true });
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();
  sender.setDefaultTimeout(10000);
  recipient.setDefaultTimeout(10000);
  const errors = [];
  sender.on('pageerror', error => errors.push(error.message));
  recipient.on('pageerror', error => errors.push(error.message));

  await sender.goto(base);
  await sender.getByRole('button', { name: 'Create an account', exact: true }).click();
  await sender.getByLabel('Email address').fill('handoff-browser@example.test');
  await sender.getByLabel('Password', { exact: true }).fill('Synthetic password 2026!');
  await sender.getByRole('button', { name: 'Create account', exact: true }).click();
  await sender.getByText('Choose a file to get started.', { exact: true }).waitFor();

  const files = ['Report.txt', 'Photo notes.txt', 'Résumé.txt'].map((name, index) => ({
    name, mimeType: 'text/plain', buffer: Buffer.from([65 + index, 0, 255, index]),
  }));
  await sender.locator('#file-input').setInputFiles(files);
  await sender.getByText('Uploaded 3 files.', { exact: true }).waitFor();
  for (const { name } of files) {
    const checkbox = sender.getByRole('checkbox', { name: 'Select ' + name + ' for handoff', exact: true });
    await checkbox.press('Space');
    assert.equal(await checkbox.isChecked(), true);
  }
  await sender.getByRole('button', { name: 'Create handoff link' }).press('Enter');
  const link = sender.getByLabel('Recipient link');
  await link.waitFor();
  const url = new URL(await link.inputValue());
  assert.equal(url.origin, base);
  assert.equal(url.pathname, '/receive.html');
  assert.equal(url.search, '');
  assert.ok(url.hash.length === 44);
  assert.equal(await link.evaluate(input => document.activeElement === input), true);
  assert.ok(await sender.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await recipient.goto(url.href);
  await recipient.getByText('0 of 3 verified', { exact: true }).waitFor();
  assert.deepEqual(await recipientContext.cookies(), []);
  const confirm = recipient.getByRole('button', { name: 'Confirm receipt' });
  assert.equal(await confirm.isDisabled(), true);
  assert.ok(await recipient.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  async function download(file, retry = false) {
    const button = recipient.getByRole('button', { name: (retry ? 'Retry download ' : 'Download ') + file.name, exact: true });
    const [saved] = await Promise.all([recipient.waitForEvent('download'), button.press('Enter')]);
    assert.equal(saved.suggestedFilename(), file.name);
    assert.deepEqual(await fs.readFile(await saved.path()), file.buffer);
  }

  await download(files[0]);
  await download(files[2]);
  const delayed = files[1];
  await recipient.route('**/api/receive/files/*/download', route => route.fulfill({
    status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(delayed.buffer.length),
  }), { times: 1 });
  await recipient.getByRole('button', { name: 'Download ' + delayed.name, exact: true }).press('Enter');
  await recipient.getByText('Checksum mismatch. Retry this file.', { exact: true }).waitFor();
  await recipient.getByText('2 of 3 verified', { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await recipient.route('**/api/receive/files/*/download', route => route.abort(), { times: 1 });
  await recipient.getByRole('button', { name: 'Retry download ' + delayed.name, exact: true }).press('Enter');
  await recipient.getByText('Download interrupted. Retry this file.', { exact: true }).waitFor();
  await recipient.getByText('2 of 3 verified', { exact: true }).waitFor();
  await download(delayed, true);
  await recipient.getByText('3 of 3 verified', { exact: true }).waitFor();

  await recipient.getByLabel('Recipient-entered name').fill('Synthetic recipient');
  await confirm.press('Enter');
  await recipient.getByRole('heading', { name: 'Receipt confirmed' }).waitFor();
  const time = await recipient.locator('#receipt time').getAttribute('datetime');
  const repeat = await recipientContext.request.post(base + '/api/receive/confirm', {
    headers: { 'X-Handoff-Token': url.hash.slice(1), 'X-Requested-With': 'FileServer' },
    data: { recipientName: 'Different name on retry' },
  });
  assert.equal(repeat.status(), 200);
  assert.deepEqual((await repeat.json()).receipt, { recipientName: 'Synthetic recipient', confirmedAt: time });
  assert.equal(await connection.db.collection('handoffs').countDocuments({ receipt: { $ne: null } }), 1);

  await sender.getByRole('button', { name: 'Refresh handoffs' }).press('Enter');
  await sender.getByText('Recipient-entered name: Synthetic recipient', { exact: false }).waitFor();
  assert.deepEqual(await sender.locator('#handoff-list time').evaluateAll(nodes => nodes.map(node => node.dateTime)), [time]);
  await recipient.reload();
  await recipient.getByRole('heading', { name: 'Receipt confirmed' }).waitFor();
  assert.equal(await recipient.locator('#receipt time').getAttribute('datetime'), time);

  const corrected = { name: 'Corrected photo notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Corrected notes') };
  await sender.locator('#file-input').setInputFiles(corrected);
  await sender.getByText('Uploaded 1 file.', { exact: true }).waitFor();
  await recipient.getByRole('button', { name: 'Request replacement for ' + delayed.name }).press('Enter');
  await recipient.getByLabel('Reason for replacing ' + delayed.name).fill('Please include the updated entrance.');
  await recipient.getByRole('button', { name: 'Send replacement request' }).press('Enter');
  await recipient.getByText(/Replacement requested for Photo notes/).waitFor();
  await sender.getByRole('button', { name: 'Refresh handoffs' }).press('Enter');
  await sender.getByText(/Replacement requested for Photo notes/).waitFor();
  await sender.getByLabel('Replacement file').selectOption({ label: corrected.name });
  await sender.getByRole('button', { name: 'Apply replacement', exact: true }).press('Enter');
  await sender.getByText('Replacement ready', { exact: true }).waitFor();

  await recipient.getByRole('button', { name: 'Refresh handoff', exact: true }).press('Enter');
  await recipient.getByText('2 of 3 verified', { exact: true }).waitFor();
  await recipient.getByText('Receipt for revision 1', { exact: true }).press('Enter');
  assert.equal(await recipient.locator('#recipient-receipt-history time').getAttribute('datetime'), time);
  await download(corrected);
  await recipient.getByText('3 of 3 verified', { exact: true }).waitFor();
  await recipient.getByLabel('Recipient-entered name').fill('Second confirmation');
  await confirm.press('Enter');
  await recipient.locator('#receipt-details').filter({ hasText: 'Revision 2' }).waitFor();
  const secondTime = await recipient.locator('#receipt time').getAttribute('datetime');
  await sender.getByRole('button', { name: 'Refresh handoffs' }).press('Enter');
  await sender.getByText(/Recipient-entered name: Second confirmation/).waitFor();
  assert.deepEqual(await sender.locator('#handoff-list time').evaluateAll(nodes => nodes.map(node => node.dateTime)), [secondTime, time]);

  sender.once('dialog', dialog => dialog.accept());
  await sender.getByRole('button', { name: /^Revoke link expiring/ }).press('Enter');
  await sender.getByText(/^Revoked · 3 of 3 verified/).waitFor();
  await recipient.reload();
  await recipient.getByText('The sender revoked this handoff link.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('receipt guidance allows recovery from a pending replacement and a stale revision', { timeout: 60000 }, async t => {
  const { start } = await createFixture(t, { ALLOW_REGISTRATION: 'false' });
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(base + '/demo');
  await page.getByRole('button', { name: 'Start sample handoff' }).press('Enter');
  const confirm = page.getByRole('button', { name: 'Confirm receipt' });
  const refresh = page.getByRole('button', { name: 'Refresh handoff', exact: true });
  const name = page.getByLabel('Recipient-entered name');
  await name.fill('Replacement fixture reviewer');
  async function download(filename) {
    await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download ' + filename, exact: true }).press('Enter'),
    ]);
  }
  for (const filename of ['Inspection summary.txt', 'Photo checklist.txt', 'Reviewer notes.txt']) await download(filename);
  await page.getByText('3 of 3 verified', { exact: true }).waitFor();
  assert.equal(await confirm.isEnabled(), true);

  await page.getByRole('button', { name: 'Request replacement for Reviewer notes.txt' }).press('Enter');
  await page.getByLabel('Reason for replacing Reviewer notes.txt').fill('Please correct the instructions.');
  await page.getByRole('button', { name: 'Send replacement request' }).press('Enter');
  await page.getByText('Resolve or dismiss the replacement request before confirming receipt.', { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await page.getByRole('button', { name: 'Dismiss replacement request' }).press('Enter');
  await page.getByText('Resolve or dismiss the replacement request before confirming receipt.', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await confirm.isEnabled(), true);

  // Change the sample from a separate client without refreshing the open recipient view.
  const token = await page.evaluate(() => location.hash.slice(1));
  const headers = { 'X-Handoff-Token': token, 'X-Requested-With': 'FileServer' };
  const receive = base + '/api/receive';
  const previous = await (await context.request.get(receive, { headers })).json();
  const replacement = await context.request.post(receive + '/files/' + previous.sampleReplacement.fileId + '/replacement', {
    headers, data: { revision: previous.revision, reason: 'Updated in the other view.' },
  });
  assert.equal(replacement.status(), 204);
  const pending = await (await context.request.get(receive, { headers })).json();
  const applied = await context.request.post(receive + '/demo/replacement', {
    headers, data: { revision: pending.revision, requestId: pending.replacement.id },
  });
  assert.equal(applied.status(), 204);

  await confirm.press('Enter');
  await page.getByText('Refresh the handoff before confirming receipt.', { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await refresh.evaluate(button => document.activeElement === button), true);
  await refresh.press('Enter');
  await page.getByText('Revision 2', { exact: true }).waitFor();
  await page.getByText('2 of 3 verified', { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await download('Corrected reviewer notes.txt');
  await page.getByText('3 of 3 verified', { exact: true }).waitFor();
  await confirm.press('Enter');
  await page.locator('#receipt-details').filter({ hasText: 'Revision 2' }).waitFor();
});

test('a signed-out visitor replaces the flagged sample file without repeating verified downloads', { timeout: 60000 }, async t => {
  const { start } = await createFixture(t, { ALLOW_REGISTRATION: 'false' });
  const { server } = await start();
  const base = 'http://127.0.0.1:' + server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  async function openSample(target) {
    await target.goto(base + '/demo');
    await target.getByRole('button', { name: 'Start sample handoff' }).press('Enter');
    await target.getByText('0 of 3 verified', { exact: true }).waitFor();
  }
  await openSample(page);
  for (const name of ['Inspection summary.txt', 'Photo checklist.txt']) {
    const [saved] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download ' + name }).press('Enter')]);
    assert.deepEqual(await fs.readFile(await saved.path()), await fs.readFile(path.join(__dirname, '../src/demo-files', name)));
  }
  await page.getByRole('button', { name: 'Request replacement for Reviewer notes.txt' }).press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'replacement-reason');
  await page.getByLabel('Reason for replacing Reviewer notes.txt').fill('The access instructions changed.');
  await page.getByRole('button', { name: 'Send replacement request' }).press('Enter');
  await page.getByText(/Replacement requested for Reviewer notes/).waitFor();
  await page.getByRole('button', { name: 'Sender view' }).press('Enter');
  await page.locator('#demo-replacement-status').filter({ hasText: 'The access instructions changed' }).waitFor();
  await page.getByRole('button', { name: 'Apply sample replacement' }).press('Enter');
  await page.getByText('2 of 3 verified · Replacement ready · Revision 2', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Recipient view' }).press('Enter');
  const name = 'Corrected reviewer notes.txt';
  await page.getByRole('button', { name: 'Download ' + name }).waitFor();
  await page.getByText('2 of 3 verified', { exact: true }).waitFor();
  const [saved] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download ' + name }).press('Enter')]);
  assert.deepEqual(await fs.readFile(await saved.path()), await fs.readFile(path.join(__dirname, '../src/demo-files', name)));
  await page.getByText('3 of 3 verified', { exact: true }).waitFor();
  await page.getByLabel('Recipient-entered name').fill('Demo reviewer');
  await page.getByRole('button', { name: 'Confirm receipt' }).press('Enter');
  await page.locator('#receipt-details').filter({ hasText: 'Revision 2' }).waitFor();
  const receipt = await page.locator('#receipt-details').textContent();
  await page.getByRole('button', { name: 'Sender view' }).press('Enter');
  await page.locator('#demo-sender-receipt').waitFor();
  assert.equal(await page.locator('#demo-sender-receipt').textContent(), receipt);
  assert.deepEqual(await context.cookies(), []);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  const independent = await browser.newContext({ viewport: { width: 320, height: 800 } });
  const second = await independent.newPage();
  await openSample(second);
  assert.equal(await second.locator('#recipient-replacement').isVisible(), false);
  assert.equal(await second.locator('#receipt').isVisible(), false);
  await second.getByRole('button', { name: 'Sender view' }).press('Enter');
  await second.getByText('0 of 3 verified · Awaiting receipt', { exact: true }).waitFor();
  assert.equal(await second.getByRole('button', { name: 'Apply sample replacement' }).isVisible(), false);
});

test('a signed-out recruiter retries one sample file and sees the same receipt in both views', { timeout: 60000 }, async t => {
  const { connection, start } = await createFixture(t, { ALLOW_REGISTRATION: 'false' });
  const running = await start();
  const base = 'http://127.0.0.1:' + running.server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));

  async function openDemo(target) {
    const before = await connection.db.collection('handoffs').countDocuments();
    await target.goto(base);
    await target.getByRole('heading', { name: 'Sign in' }).waitFor();
    assert.equal(await target.locator('#start-demo').count(), 0);
    assert.equal(await target.locator('#workspace').isHidden(), true);
    assert.equal(await target.locator('a[href="/demo"]').count(), 0);
    assert.equal((await target.request.get(base + '/api/files')).status(), 401);
    assert.equal((await target.request.post(base + '/api/handoffs', {
      headers: { 'X-Requested-With': 'FileServer' }, data: {},
    })).status(), 401);
    await target.goto(base + '/demo');
    const start = target.getByRole('button', { name: 'Start sample handoff' });
    await start.waitFor();
    assert.equal(await connection.db.collection('handoffs').countDocuments(), before);
    await start.press('Enter');
    await target.getByText('0 of 3 verified', { exact: true }).waitFor();
    assert.ok(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }

  await openDemo(page);
  await page.goBack();
  await page.waitForURL(base + '/demo');
  assert.equal(await page.getByRole('button', { name: 'Start sample handoff' }).isEnabled(), true);
  assert.equal(await connection.db.collection('handoffs').countDocuments({ demo: true }), 1);
  await page.goForward();
  await page.getByText('0 of 3 verified', { exact: true }).waitFor();
  assert.deepEqual(await context.cookies(), []);
  const token = await page.evaluate(() => location.hash.slice(1));
  assert.ok(token.length === 43);
  const sender = page.getByRole('button', { name: 'Sender view' });
  const recipient = page.getByRole('button', { name: 'Recipient view' });
  const confirm = page.getByRole('button', { name: 'Confirm receipt' });
  const recipientName = page.getByLabel('Recipient-entered name');
  await recipientName.fill('Sample recruiter');
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await cursor(confirm), 'default');
  const verifyAll = page.getByText('Download and verify all 3 files before confirming receipt.', { exact: true });
  await verifyAll.waitFor();
  await page.getByText('In this sample, you can request a replacement for Reviewer notes.txt.', { exact: true }).waitFor();
  await sender.press('Enter');
  await page.getByText('0 of 3 verified · Awaiting receipt', { exact: true }).waitFor();
  assert.equal(await sender.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'demo-sender-title');
  const previousRow = await page.locator('#recipient-checklist li').first().elementHandle();
  await recipient.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'checklist-title');
  await page.waitForFunction(row => !row.isConnected, previousRow);
  await previousRow.dispose();

  async function download(name, label = 'Download ') {
    const button = page.getByRole('button', { name: label + name, exact: true });
    const [saved] = await Promise.all([page.waitForEvent('download'), button.press('Enter')]);
    assert.equal(saved.suggestedFilename(), name);
    assert.deepEqual(await fs.readFile(await saved.path()), await fs.readFile(path.join(__dirname, '../src/demo-files', name)));
  }

  await download('Inspection summary.txt');
  await download('Photo checklist.txt');
  await page.route('**/api/receive/files/*/download', route => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Download Reviewer notes.txt', exact: true }).press('Enter');
  await page.getByText('Download interrupted. Retry this file.', { exact: true }).waitFor();
  await page.getByText('2 of 3 verified', { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await verifyAll.waitFor();
  assert.equal(await page.getByRole('button', { name: /^Retry download / }).count(), 1);
  await download('Reviewer notes.txt', 'Retry download ');
  await page.getByText('3 of 3 verified', { exact: true }).waitFor();
  await recipientName.fill('');
  assert.equal(await confirm.isDisabled(), true);
  await recipientName.fill('   ');
  assert.equal(await confirm.isDisabled(), true);
  await page.getByText('Enter your name to confirm receipt.', { exact: true }).waitFor();
  await recipientName.fill('Sample recruiter');
  assert.equal(await confirm.isEnabled(), true);
  assert.equal(await cursor(confirm), 'pointer');
  await page.route('**/api/receive/confirm', route => route.fulfill({
    status: 503, json: { message: 'Receipt saving is temporarily unavailable. Try again.' },
  }), { times: 1 });
  await confirm.press('Enter');
  await page.getByText('Receipt saving is temporarily unavailable. Try again.', { exact: true }).waitFor();
  assert.equal(await confirm.isEnabled(), true);
  assert.equal(await cursor(confirm), 'pointer');
  const confirmationStarted = Promise.withResolvers();
  const releaseConfirmation = Promise.withResolvers();
  let requestsSent = 0;
  await page.route('**/api/receive/confirm', async route => {
    requestsSent++;
    confirmationStarted.resolve();
    await releaseConfirmation.promise;
    await route.continue();
  });
  await confirm.press('Enter');
  try {
    await confirmationStarted.promise;
    await page.getByText('Saving receipt…', { exact: true }).waitFor();
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await cursor(confirm), 'wait');
    await page.locator('#receipt-form').evaluate(form => form.requestSubmit());
    await sender.press('Enter');
    await page.getByText('3 of 3 verified · Awaiting receipt', { exact: true }).waitFor();
  } finally {
    releaseConfirmation.resolve();
  }
  await page.getByText('3 of 3 verified · Receipt confirmed', { exact: true }).waitFor();
  await recipient.press('Enter');
  const receipt = page.locator('#receipt');
  await receipt.getByRole('heading', { name: 'Receipt confirmed' }).waitFor();
  const confirmedAt = await receipt.locator('time').getAttribute('datetime');
  assert.equal(requestsSent, 1);
  const repeat = await context.request.post(base + '/api/receive/confirm', {
    headers: { 'X-Handoff-Token': token, 'X-Requested-With': 'FileServer' },
    data: { recipientName: 'Different retry name' },
  });
  assert.equal(repeat.status(), 200);
  assert.deepEqual((await repeat.json()).receipt, { recipientName: 'Sample recruiter', confirmedAt });
  assert.equal(await connection.db.collection('handoffs').countDocuments({ demo: true, receipt: { $ne: null } }), 1);

  await sender.press('Enter');
  await page.getByText('3 of 3 verified · Receipt confirmed', { exact: true }).waitFor();
  const senderReceipt = page.locator('#demo-sender-receipt');
  await senderReceipt.waitFor();
  assert.equal(await senderReceipt.textContent(), await receipt.locator('p').textContent());
  await page.locator('#demo-sender').getByText(/shares the same verification progress/).waitFor();
  assert.equal(await senderReceipt.locator('time').getAttribute('datetime'), confirmedAt);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.reload();
  await receipt.getByRole('heading', { name: 'Receipt confirmed' }).waitFor();
  assert.equal(await receipt.locator('time').getAttribute('datetime'), confirmedAt);

  const independent = await browser.newContext({ viewport: { width: 320, height: 800 } });
  const second = await independent.newPage();
  second.setDefaultTimeout(10000);
  await openDemo(second);
  assert.ok(await second.evaluate(initial => location.hash.slice(1) !== initial, token));
  assert.deepEqual(await independent.cookies(), []);
  assert.equal(await second.locator('#receipt').isVisible(), false);
  await second.getByRole('button', { name: 'Sender view' }).press('Enter');
  await second.getByText('0 of 3 verified · Awaiting receipt', { exact: true }).waitFor();
  assert.equal(await second.locator('#demo-sender-receipt').isVisible(), false);
  assert.deepEqual(errors, []);
});
