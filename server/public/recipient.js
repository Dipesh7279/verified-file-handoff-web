const get = id => document.getElementById(id);
const token = window.location.hash.slice(1);
const noticeBox = get('recipient-status');
const checklist = get('recipient-checklist');
const retryLoad = get('retry-handoff');
const supportsChecksum = typeof window.crypto?.subtle?.digest === 'function';
const form = get('receipt-form');
const confirmReceipt = get('confirm-receipt');
const recipientName = get('recipient-name');
const receiptGuidance = get('receipt-guidance');
const recipientPanel = get('recipient-handoff');
const senderPanel = get('demo-sender');
const demoViews = get('demo-views');
const replacementForm = get('replacement-form');
const verified = new Set();
const downloads = new Set();
let handoff;
let ended = false;
let confirming = false;
let refreshBeforeConfirming = false;
let viewVersion = 0;
let loadVersion = 0;
let replacementTarget;
let changingReplacement = false;

function notice(message, isError = false) {
  noticeBox.textContent = message;
  noticeBox.classList.toggle('is-error', isError);
  noticeBox.hidden = !message;
}

async function request(path = '', body, method = 'POST') {
  const headers = { 'X-Handoff-Token': token };
  const options = { headers };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['X-Requested-With'] = 'FileServer';
    options.method = method;
    options.body = JSON.stringify(body);
  }
  const response = await fetch('/api/receive' + path, options);
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const error = new Error(result?.message || 'The handoff request failed. Try again.');
    error.status = response.status;
    throw error;
  }
  return response;
}

function receiptBlocker() {
  if (confirming) return 'Saving receipt…';
  if (refreshBeforeConfirming) return 'Refresh the handoff before confirming receipt.';
  if (handoff.replacement) return 'Resolve or dismiss the replacement request before confirming receipt.';
  if (verified.size !== handoff.files.length) {
    if (!supportsChecksum) return 'Open the link in a browser that supports file verification to continue.';
    const files = handoff.files.length === 1 ? 'the file' : 'all ' + handoff.files.length + ' files';
    return 'Download and verify ' + files + ' before confirming receipt.';
  }
  if (!recipientName.value.trim()) return 'Enter your name to confirm receipt.';
  return '';
}

function updateProgress() {
  if (!handoff) return;
  get('verified-progress').textContent = verified.size + ' of ' + handoff.files.length + ' verified';
  const guidance = ended || handoff.receipt ? '' : receiptBlocker();
  confirmReceipt.disabled = ended || Boolean(handoff.receipt || guidance);
  confirmReceipt.setAttribute('aria-busy', String(confirming));
  if (receiptGuidance.textContent !== guidance) receiptGuidance.textContent = guidance;
  if (handoff.revision > 1 && !handoff.replacement && !handoff.receipt && verified.size === handoff.files.length) {
    get('recipient-replacement-status').textContent = 'Replacement verified. Confirm receipt to finish.';
  }
}

function renderReceipt(target, receipt, revision) {
  const time = document.createElement('time');
  time.dateTime = receipt.confirmedAt;
  time.textContent = new Date(receipt.confirmedAt).toLocaleString();
  target.replaceChildren('Recipient-entered name: ' + receipt.recipientName + ' · Confirmed ', time, ' · Revision ' + revision);
}

function renderHistory(target, history) {
  target.hidden = !history.length;
  target.replaceChildren(...history.map(previous => {
    const details = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = 'Receipt for revision ' + previous.revision;
    const receipt = document.createElement('p');
    renderReceipt(receipt, previous.receipt, previous.revision);
    const files = document.createElement('ul');
    for (const file of previous.files) {
      const item = document.createElement('li');
      item.textContent = file.name + ' · SHA-256 ' + file.checksum;
      files.append(item);
    }
    details.append(title, receipt, files);
    return details;
  }));
}

function showReceipt(receipt, moveFocus = false) {
  form.hidden = true;
  if (!handoff.replacement) get('recipient-replacement').hidden = true;
  get('receipt').hidden = false;
  renderReceipt(get('receipt-details'), receipt, handoff.revision);
  if (moveFocus && !recipientPanel.hidden) get('receipt-title').focus();
}

function closeHandoff(message) {
  ended = true;
  retryLoad.hidden = true;
  recipientPanel.hidden = true;
  senderPanel.hidden = true;
  demoViews.hidden = true;
  notice(message, true);
}

async function showDemoView(sender, moveFocus = true) {
  const version = ++viewVersion;
  recipientPanel.hidden = sender;
  senderPanel.hidden = !sender;
  get('view-recipient').setAttribute('aria-pressed', String(!sender));
  get('view-sender').setAttribute('aria-pressed', String(sender));
  notice('');
  if (!sender) {
    if (moveFocus) get('checklist-title').focus();
    return;
  }

  if (moveFocus) get('demo-sender-title').focus();
  const status = get('demo-sender-status');
  const receipt = get('demo-sender-receipt');
  status.textContent = 'Loading receipt status…';
  receipt.hidden = true;
  try {
    const current = await (await request()).json();
    if (ended || version !== viewVersion) return;
    const count = current.files.filter(file => file.verified).length;
    status.textContent = count + ' of ' + current.files.length + ' verified · '
      + (current.replacement ? 'Replacement requested'
        : current.receipt ? 'Receipt confirmed' : current.revision > 1 ? 'Replacement ready' : 'Awaiting receipt');
    if (current.revision > 1) status.textContent += ' · Revision ' + current.revision;
    get('demo-replacement').hidden = !current.replacement;
    if (current.replacement) {
      get('demo-replacement-status').textContent = current.replacement.name + ' · ' + current.replacement.reason
        + ' · Replace with ' + current.sampleReplacement.name;
      const apply = get('apply-demo-replacement');
      apply.onclick = () => changeReplacement('/demo/replacement', {
        revision: current.revision, requestId: current.replacement.id,
      });
    }
    renderHistory(get('demo-receipt-history'), current.receiptHistory);
    if (current.receipt) {
      renderReceipt(receipt, current.receipt, current.revision);
      receipt.hidden = false;
    }
  } catch (error) {
    if (ended || version !== viewVersion) return;
    if (error.status === 410 || error.status === 404) {
      closeHandoff('This sample handoff is no longer available. Start a new sample at /demo.');
    } else {
      status.textContent = 'Could not load the sender view. Select Sender view to retry.';
    }
  }
}

get('view-recipient').addEventListener('click', () => {
  showDemoView(false);
  loadHandoff();
});
get('view-sender').addEventListener('click', () => showDemoView(true));

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function saveDownload(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function updateDownloadControls() {
  const busy = downloads.size > 0;
  for (const button of checklist.querySelectorAll('[data-handoff-download]')) {
    button.disabled = !supportsChecksum || busy;
  }
  const progress = get('download-progress');
  progress.hidden = !busy;
  progress.textContent = busy ? 'Wait for this file to finish verifying before downloading another.' : '';
}

function fileRow(file) {
  const revision = handoff.revision;
  const downloadKey = revision + ':' + file.id;
  const row = document.createElement('li');
  const name = document.createElement('strong');
  name.textContent = file.name;
  const state = document.createElement('p');
  state.className = 'muted';
  state.setAttribute('role', 'status');
  state.textContent = file.verified ? 'Verified' : 'Waiting for download';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'text-button';
  button.dataset.handoffDownload = '';
  button.textContent = 'Download';
  button.disabled = !supportsChecksum;
  button.setAttribute('aria-label', 'Download ' + file.name);
  button.addEventListener('click', async () => {
    if (!supportsChecksum || downloads.size > 0) return;
    downloads.add(downloadKey);
    const hadFocus = document.activeElement === button;
    updateDownloadControls();
    state.textContent = 'Downloading and verifying…';
    let receivedBytes = false;
    try {
      const filePath = '/files/' + encodeURIComponent(file.id);
      const bytes = await (await request(filePath + '/download')).arrayBuffer();
      receivedBytes = true;
      if (bytes.byteLength !== file.size || await sha256(bytes) !== file.checksum) {
        throw new Error('Checksum mismatch. Retry this file.');
      }
      const prefix = new TextEncoder().encode(handoff.challenge);
      const challengeBytes = new Uint8Array(prefix.length + bytes.byteLength);
      challengeBytes.set(prefix);
      challengeBytes.set(new Uint8Array(bytes), prefix.length);
      await request(filePath + '/verify', { proof: await sha256(challengeBytes), revision });
      if (ended || handoff.revision !== revision) return;
      verified.add(file.id);
      if (!row.isConnected) {
        const currentRow = checklist.querySelector('[data-file-id="' + file.id + '"]');
        if (currentRow) currentRow.replaceWith(fileRow({ ...file, verified: true }));
      }
      state.textContent = 'Verified';
      button.textContent = 'Download';
      button.setAttribute('aria-label', 'Download ' + file.name);
      saveDownload(bytes, file.name);
      if (!senderPanel.hidden) void showDemoView(true, false);
    } catch (error) {
      if (error.status === 410) return closeHandoff(error.message);
      if (error.status === 409) notice(error.message, true);
      let message = error.message;
      if (error instanceof TypeError) {
        message = receivedBytes ? 'Could not finish verifying or saving this file. Retry this file.'
          : 'Download interrupted. Retry this file.';
      }
      state.textContent = verified.has(file.id) ? 'Previously verified. ' + message : message;
      button.textContent = 'Retry download';
      button.setAttribute('aria-label', 'Retry download ' + file.name);
    } finally {
      downloads.delete(downloadKey);
      updateDownloadControls();
      if (!ended) {
        updateProgress();
        if (hadFocus && document.activeElement === document.body) {
          const currentButton = checklist.querySelector('[data-file-id="' + file.id + '"] button');
          currentButton?.focus();
        }
      }
    }
  });
  row.dataset.fileId = file.id;
  row.append(name, state, button);
  if (handoff.canRequestReplacement && !handoff.replacement
    && (!handoff.demo || file.id === handoff.sampleReplacement.fileId)) {
    const replace = document.createElement('button');
    replace.type = 'button';
    replace.className = 'text-button';
    replace.textContent = 'Request replacement';
    replace.setAttribute('aria-label', 'Request replacement for ' + file.name);
    replace.addEventListener('click', () => {
      replacementTarget = { id: file.id, revision, button: replace };
      replacementForm.hidden = false;
      get('replacement-reason-label').textContent = 'Reason for replacing ' + file.name;
      get('replacement-reason').value = '';
      get('replacement-reason').focus();
    });
    row.append(replace);
  }
  return row;
}

async function changeReplacement(path, body, method = 'POST') {
  if (changingReplacement) return;
  changingReplacement = true;
  const controls = [
    replacementForm.querySelector('[type="submit"]'), get('dismiss-replacement'), get('apply-demo-replacement'),
  ];
  controls.forEach(button => { button.disabled = true; });
  notice('');
  try {
    await request(path, body, method);
    replacementTarget = undefined;
    replacementForm.hidden = true;
    if (!senderPanel.hidden) await showDemoView(true);
    else {
      await loadHandoff();
      if (!ended) get(handoff.replacement ? 'dismiss-replacement' : 'checklist-title').focus();
    }
  } catch (error) {
    if (error.status === 410) closeHandoff(error.message);
    else notice(error.message, true);
  } finally {
    changingReplacement = false;
    controls.forEach(button => { button.disabled = false; });
  }
}

replacementForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!replacementTarget) return;
  changeReplacement('/files/' + encodeURIComponent(replacementTarget.id) + '/replacement', {
    reason: get('replacement-reason').value, revision: replacementTarget.revision,
  });
});
get('cancel-replacement-form').addEventListener('click', () => {
  replacementForm.hidden = true;
  (replacementTarget?.button.isConnected ? replacementTarget.button : get('checklist-title')).focus();
  replacementTarget = undefined;
});
get('dismiss-replacement').addEventListener('click', () => changeReplacement('/replacement', {
  revision: handoff.revision, requestId: handoff.replacement.id,
}, 'DELETE'));
get('refresh-handoff').addEventListener('click', loadHandoff);
retryLoad.addEventListener('click', async () => {
  retryLoad.disabled = true;
  notice('Loading handoff…');
  try {
    await loadHandoff();
  } finally {
    retryLoad.disabled = false;
    if (!ended) (handoff ? get('checklist-title') : retryLoad).focus();
  }
});
recipientName.addEventListener('input', updateProgress);

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!handoff || ended || handoff.receipt || receiptBlocker()) return;
  const revision = handoff.revision;
  confirming = true;
  updateProgress();
  notice('');
  try {
    const response = await request('/confirm', { recipientName: recipientName.value.trim(), revision });
    const { receipt } = await response.json();
    if (!ended && handoff.revision === revision) {
      handoff.receipt = receipt;
      showReceipt(receipt, true);
      if (!senderPanel.hidden) void showDemoView(true, false);
    }
  } catch (error) {
    if (error.status === 410) closeHandoff(error.message);
    else {
      refreshBeforeConfirming = error.status === 409;
      notice(error instanceof TypeError ? 'Could not confirm the receipt. Try again.' : error.message, true);
      if (!recipientPanel.hidden) get(refreshBeforeConfirming ? 'refresh-handoff' : 'recipient-name').focus();
    }
  } finally {
    confirming = false;
    updateProgress();
  }
});

async function loadHandoff() {
  const version = ++loadVersion;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return closeHandoff('This handoff link is invalid.');
  try {
    const current = await (await request()).json();
    if (ended || version !== loadVersion || (handoff && current.revision < handoff.revision)) return;
    if (current.revision !== handoff?.revision) {
      verified.clear();
      replacementTarget = undefined;
      replacementForm.hidden = true;
    } else {
      current.receipt ??= handoff.receipt;
    }
    handoff = current;
    retryLoad.hidden = true;
    get('verification-support').hidden = supportsChecksum;
    refreshBeforeConfirming = false;
    for (const file of handoff.files) if (file.verified) verified.add(file.id);
    checklist.replaceChildren(...handoff.files.map(file => fileRow({ ...file, verified: verified.has(file.id) })));
    updateDownloadControls();
    if (senderPanel.hidden) recipientPanel.hidden = false;
    demoViews.hidden = !handoff.demo;
    get('recipient-revision').textContent = 'Revision ' + handoff.revision;
    const sampleFile = handoff.demo && handoff.canRequestReplacement
      ? handoff.files.find(file => file.id === handoff.sampleReplacement.fileId)
      : undefined;
    const sampleHint = get('sample-replacement-hint');
    sampleHint.hidden = !sampleFile || Boolean(handoff.replacement);
    sampleHint.textContent = sampleFile ? 'In this sample, you can request a replacement for ' + sampleFile.name + '.' : '';
    get('recipient-replacement').hidden = !handoff.replacement && (handoff.revision === 1 || Boolean(handoff.receipt));
    get('dismiss-replacement').hidden = !handoff.replacement;
    get('recipient-replacement-status').textContent = handoff.replacement
      ? 'Replacement requested for ' + handoff.replacement.name + ' · ' + handoff.replacement.reason
      : 'Replacement ready. Verify the changed file to continue.';
    renderHistory(get('recipient-receipt-history'), handoff.receiptHistory);
    form.hidden = Boolean(handoff.receipt);
    get('receipt').hidden = !handoff.receipt;
    if (handoff.receipt) showReceipt(handoff.receipt);
    updateProgress();
    notice('');
  } catch (error) {
    if (ended || version !== loadVersion) return;
    if (error.status === 410 || error.status === 404) closeHandoff(error.message);
    else {
      notice(error instanceof TypeError ? 'Could not reach the file server. Try again.' : error.message, true);
      retryLoad.hidden = Boolean(handoff);
    }
  }
}

loadHandoff();
