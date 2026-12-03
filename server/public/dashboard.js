const get = id => document.getElementById(id);
const authPanel = get('auth-panel');
const workspace = get('workspace');
const account = get('account');
const authForm = get('auth-form');
const authStatus = get('auth-status');
const fileStatus = get('file-status');
const fileInput = get('file-input');
const uploadZone = get('upload-zone');
const requestHeader = ['X-Requested-With', 'FileServer'];

let registerMode = false;
let uploading = false;
let maxFileSize = 0;
let sessionVersion = 0;
let listRequest = 0;
let handoffRequest = 0;
let handoffCursor;
let storedFiles = [];
const selectedForHandoff = new Set();
let selectionSignature;
let creationKey;

function setStatus(element, message, isError = false) {
  element.textContent = message;
  element.classList.toggle('is-error', isError);
  element.hidden = !message;
}

function responseError(status, data) {
  const error = new Error(data?.message || 'The request could not be completed.');
  error.status = status;
  return error;
}

async function api(url, options = {}) {
  const headers = new Headers(options.headers);
  if (options.method) headers.set(...requestHeader);
  const response = await fetch(url, { ...options, headers });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok) throw responseError(response.status, data);
  return data;
}

function uploadFile(file, operationId, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/files');
    request.setRequestHeader(...requestHeader);
    request.setRequestHeader('X-Upload-Operation-Id', operationId);
    request.responseType = 'json';
    request.upload.addEventListener('progress', event => {
      if (event.lengthComputable) onProgress(event.loaded / event.total * 100);
    });
    request.addEventListener('load', () => {
      if (request.status === 201 && request.response?.file?.uploadOperationId === operationId) resolve();
      else if (request.status >= 500 || request.status === 201) unknownOutcome();
      else reject(responseError(request.status, request.response));
    });
    function unknownOutcome() {
      const error = new Error('The upload response was interrupted.');
      error.outcomeUnknown = true;
      reject(error);
    }
    request.addEventListener('error', unknownOutcome);
    request.addEventListener('abort', unknownOutcome);
    const data = new FormData();
    data.append('file', file);
    request.send(data);
  });
}

function setAuthMode(registering) {
  registerMode = registering;
  get('auth-title').textContent = registering ? 'Create account' : 'Sign in';
  get('auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  get('auth-switch').textContent = registering ? 'Back to sign in' : 'Create an account';
  get('password').autocomplete = registering ? 'new-password' : 'current-password';
  get('password').minLength = registering ? 12 : 0;
  get('password-hint').hidden = !registering;
  setStatus(authStatus, '');
}

function showSignIn(message = '', isError = false) {
  sessionVersion++;
  account.hidden = true;
  get('account-email').textContent = '';
  workspace.hidden = true;
  authPanel.hidden = false;
  get('startup-status').hidden = true;
  get('password').value = '';
  get('file-rows').replaceChildren();
  get('file-table').hidden = true;
  get('file-empty').hidden = true;
  get('file-list-feedback').hidden = true;
  get('file-count').textContent = '';
  get('upload-limit').hidden = true;
  maxFileSize = 0;
  storedFiles = [];
  selectedForHandoff.clear();
  creationKey = undefined;
  updateHandoffSelection();
  get('handoff-list').replaceChildren();
  handoffCursor = undefined;
  get('load-older-handoffs').hidden = true;
  get('handoff-empty').hidden = true;
  get('handoff-link').value = '';
  get('handoff-link-panel').hidden = true;
  setStatus(get('handoff-status'), '');
  setAuthMode(false);
  setStatus(authStatus, message, isError);
  if (message) get('email').focus();
}

function showFileError(error) {
  if (error.status === 401) {
    showSignIn('Your session ended. Sign in to continue.', true);
  } else {
    setStatus(fileStatus, error.message, true);
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) + ' ' + units[index];
}

function fileRow(file) {
  const row = document.createElement('tr');
  const name = row.insertCell();
  name.className = 'file-name';
  name.textContent = file.name;
  if (file.deleting) {
    const note = document.createElement('span');
    note.className = 'file-note';
    note.textContent = 'Deletion pending';
    name.append(note);
  }

  row.insertCell().textContent = formatSize(file.size);
  const date = row.insertCell();
  date.className = 'date-column';
  date.textContent = new Date(file.createdAt).toLocaleDateString();

  const actions = document.createElement('div');
  actions.className = 'row-actions';
  if (!file.deleting) {
    const select = document.createElement('input');
    select.type = 'checkbox';
    select.disabled = get('handoff-form').getAttribute('aria-busy') === 'true';
    select.checked = selectedForHandoff.has(file.id);
    select.setAttribute('aria-label', 'Select ' + file.name + ' for handoff');
    select.addEventListener('change', () => {
      if (select.checked) selectedForHandoff.add(file.id);
      else selectedForHandoff.delete(file.id);
      updateHandoffSelection();
    });
    const label = document.createElement('label');
    label.className = 'file-selection';
    const filename = document.createElement('span');
    filename.textContent = file.name;
    label.append(select, filename);
    name.replaceChildren(label);

    const download = document.createElement('a');
    download.className = 'text-button';
    download.textContent = 'Download';
    download.href = '/api/files/' + encodeURIComponent(file.id) + '/download';
    download.setAttribute('aria-label', 'Download ' + file.name);
    download.addEventListener('click', event => {
      event.preventDefault();
      downloadFile(file, download);
    });
    actions.append(download);
  }
  const remove = document.createElement('button');
  remove.id = 'delete-' + file.id;
  remove.type = 'button';
  remove.className = 'text-button delete-button';
  remove.textContent = file.deleting ? 'Retry deletion' : 'Delete';
  remove.setAttribute('aria-label', (file.deleting ? 'Retry deletion of ' : 'Delete ') + file.name);
  remove.addEventListener('click', () => deleteFile(file, remove));
  actions.append(remove);
  row.insertCell().append(actions);
  return row;
}

async function refreshFiles() {
  const version = sessionVersion;
  const request = ++listRequest;
  const feedback = get('file-list-feedback');
  const listStatus = get('file-list-status');
  const retry = get('retry-file-list');
  const empty = get('file-empty');
  feedback.hidden = false;
  listStatus.textContent = 'Loading files…';
  retry.hidden = true;
  empty.hidden = true;
  let result;
  try {
    result = await api('/api/files');
    if (!Array.isArray(result?.files) || !Number.isSafeInteger(result.maxFileSize) || result.maxFileSize <= 0
      || result.files.some(file => typeof file?.id !== 'string' || typeof file.name !== 'string'
        || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.createdAt !== 'string'
        || !Number.isFinite(Date.parse(file.createdAt)) || typeof file.deleting !== 'boolean')) {
      throw new Error('The server returned an invalid file list. Retry the file list.');
    }
  } catch (error) {
    if (version !== sessionVersion || request !== listRequest) return;
    if (error.status === 401) return showFileError(error);
    listStatus.textContent = error.message;
    retry.hidden = false;
    return;
  }
  // A response from a previous session or an older refresh must never update the list.
  if (version !== sessionVersion || request !== listRequest) return;
  const { files, maxFileSize: limit } = result;
  storedFiles = files;
  for (const select of document.querySelectorAll('select[data-handoff-files]')) fillReplacementOptions(select);
  const available = new Set(files.filter(file => !file.deleting).map(file => file.id));
  for (const id of selectedForHandoff) if (!available.has(id)) selectedForHandoff.delete(id);
  updateHandoffSelection();
  maxFileSize = limit;
  get('upload-limit').textContent = 'Up to ' + formatSize(limit) + ' per file.';
  get('upload-limit').hidden = false;
  get('file-count').textContent = files.length + (files.length === 1 ? ' file' : ' files');
  get('file-rows').replaceChildren(...files.map(fileRow));
  get('file-table').hidden = files.length === 0;
  feedback.hidden = true;
  empty.hidden = files.length !== 0;
  return files;
}

async function showWorkspace(user, moveFocus = false) {
  sessionVersion++;
  authPanel.hidden = true;
  get('startup-status').hidden = true;
  get('account-email').textContent = user.email;
  account.hidden = false;
  workspace.hidden = false;
  setStatus(fileStatus, '');
  if (moveFocus) get('workspace-title').focus();
  await Promise.all([refreshFiles(), refreshHandoffs()]);
}

function updateHandoffSelection() {
  const count = selectedForHandoff.size;
  const expiry = get('handoff-expiry');
  const signature = JSON.stringify([[...selectedForHandoff], expiry.value]);
  if (signature !== selectionSignature) {
    selectionSignature = signature;
    creationKey = undefined;
    clearHandoffResult();
  }
  const busy = get('handoff-form').getAttribute('aria-busy') === 'true';
  expiry.disabled = busy;
  for (const checkbox of get('file-rows').querySelectorAll('input[type="checkbox"]')) checkbox.disabled = busy;
  get('handoff-selection').textContent = count ? count + ' selected' : 'Select at least one file to create a handoff link.';
  get('create-handoff').disabled = count === 0 || busy;
}

function clearHandoffResult() {
  get('handoff-link').value = '';
  get('handoff-link-panel').hidden = true;
  get('handoff-link-summary').textContent = '';
  setStatus(get('handoff-status'), '');
}

function fillReplacementOptions(select) {
  const previous = select.value;
  const currentFiles = new Set(select.dataset.handoffFiles.split(','));
  const options = storedFiles.filter(file => !file.deleting && !currentFiles.has(file.id))
    .map(file => new Option(file.name, file.id));
  select.replaceChildren(new Option(options.length ? 'Choose a stored file' : 'Upload a replacement above', ''), ...options);
  select.value = options.some(option => option.value === previous) ? previous : '';
}

function replacementEditor(handoff) {
  const section = document.createElement('div');
  const status = document.createElement('p');
  status.textContent = 'Replacement requested for ' + handoff.replacement.name + ' · ' + handoff.replacement.reason;
  const form = document.createElement('form');
  form.className = 'handoff-form';
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.required = true;
  select.dataset.handoffFiles = handoff.fileIds.join(',');
  fillReplacementOptions(select);
  label.append('Replacement file ', select);
  const apply = document.createElement('button');
  apply.type = 'submit';
  apply.className = 'button button-primary';
  apply.textContent = 'Apply replacement';
  form.append(label, apply);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (apply.disabled || !select.value) return;
    const version = sessionVersion;
    apply.disabled = true;
    try {
      await api('/api/handoffs/' + handoff.id + '/replacement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: handoff.revision, requestId: handoff.replacement.id, fileId: select.value }),
      });
      if (version !== sessionVersion) return;
      setStatus(get('handoff-status'), 'Replacement ready. The recipient can verify the changed file.');
      await refreshHandoffs();
      restoreActionFocus(version, true, get('refresh-handoffs'));
    } catch (error) {
      if (version !== sessionVersion) return;
      if (error.status === 401) showFileError(error);
      else setStatus(get('handoff-status'), error.message, true);
    } finally {
      apply.disabled = false;
    }
  });
  section.append(status, form);
  return section;
}

function handoffReceipt(receipt, revision) {
  const line = document.createElement('p');
  line.className = 'muted';
  const time = document.createElement('time');
  time.dateTime = receipt.confirmedAt;
  time.textContent = new Date(receipt.confirmedAt).toLocaleString();
  line.append('Recipient-entered name: ' + receipt.recipientName + ' · Confirmed ', time, ' · Revision ' + revision);
  return line;
}

function handoffRow(handoff) {
  const row = document.createElement('li');
  const summary = document.createElement('p');
  const expires = new Date(handoff.expiresAt).toLocaleString();
  summary.textContent = handoff.status + ' · ' + handoff.verifiedCount + ' of ' + handoff.fileCount
    + ' verified · Expires ' + expires + ' · Revision ' + handoff.revision;
  row.append(summary);
  if (handoff.unavailableCount) {
    const unavailable = document.createElement('p');
    unavailable.className = 'muted';
    const count = handoff.unavailableCount;
    unavailable.textContent = count + (count === 1 ? ' shared file is unavailable.' : ' shared files are unavailable.');
    row.append(unavailable);
  }
  if (handoff.receipt) {
    row.append(handoffReceipt(handoff.receipt, handoff.revision));
  }
  if (handoff.receipt || handoff.receiptHistory.length) {
    const meaning = document.createElement('p');
    meaning.className = 'muted';
    meaning.textContent = 'Anyone using this link shares the same verification progress. The receipt records the revision and the name entered by whoever confirms.';
    row.append(meaning);
  }
  for (const previous of handoff.receiptHistory) {
    const details = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = 'Receipt for revision ' + previous.revision;
    const files = document.createElement('ul');
    for (const file of previous.files) {
      const item = document.createElement('li');
      item.textContent = file.name + ' · SHA-256 ' + file.checksum;
      files.append(item);
    }
    details.append(title, handoffReceipt(previous.receipt, previous.revision), files);
    row.append(details);
  }
  if (handoff.status === 'Pending' || handoff.status === 'Confirmed') {
    if (handoff.replacement) row.append(replacementEditor(handoff));
    else if (handoff.revision > 1 && !handoff.receipt) {
      const ready = document.createElement('p');
      ready.textContent = 'Replacement ready';
      row.append(ready);
    }
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'text-button delete-button';
    revoke.textContent = 'Revoke link';
    revoke.setAttribute('aria-label', 'Revoke link expiring ' + expires);
    revoke.addEventListener('click', async () => {
      if (!window.confirm('Revoke this handoff link?')) return;
      const version = sessionVersion;
      revoke.disabled = true;
      try {
        await api('/api/handoffs/' + handoff.id, { method: 'DELETE' });
        if (version === sessionVersion) {
          const link = get('handoff-link');
          if (link.dataset.handoffId === handoff.id) {
            link.value = '';
            get('handoff-link-panel').hidden = true;
          }
          await refreshHandoffs();
          restoreActionFocus(version, true, get('refresh-handoffs'));
        }
      } catch (error) {
        if (version === sessionVersion) setStatus(get('handoff-status'), error.message, true);
      } finally {
        revoke.disabled = false;
      }
    });
    row.append(revoke);
  }
  return row;
}

async function refreshHandoffs() {
  await loadHandoffHistory();
}

async function loadHandoffHistory(before) {
  const version = sessionVersion;
  const request = ++handoffRequest;
  const status = get('handoff-history-status');
  const loadOlder = get('load-older-handoffs');
  const hadFocus = document.activeElement === loadOlder;
  loadOlder.disabled = true;
  setStatus(status, before ? 'Loading older handoffs…' : 'Refreshing handoff history…');
  try {
    const query = before ? '?before=' + encodeURIComponent(before) : '';
    const { handoffs, nextCursor } = await api('/api/handoffs' + query);
    if (version === sessionVersion && request === handoffRequest) {
      const list = get('handoff-list');
      const rows = handoffs.map(handoffRow);
      if (before) list.append(...rows);
      else list.replaceChildren(...rows);
      handoffCursor = nextCursor;
      loadOlder.hidden = !nextCursor;
      get('handoff-empty').hidden = list.childElementCount !== 0;
      setStatus(status, '');
    }
  } catch (error) {
    if (version === sessionVersion && request === handoffRequest) {
      get('handoff-empty').hidden = true;
      if (error.status === 401) showFileError(error);
      else setStatus(status, before ? 'Could not load older handoffs. Try again.'
        : 'Could not refresh handoff history. Use Refresh handoffs to retry.', true);
    }
  } finally {
    if (version === sessionVersion && request === handoffRequest) {
      loadOlder.disabled = false;
      if (hadFocus && document.activeElement === document.body) {
        (loadOlder.hidden ? get('refresh-handoffs') : loadOlder).focus();
      }
    }
  }
}

get('refresh-handoffs').addEventListener('click', refreshHandoffs);
get('load-older-handoffs').addEventListener('click', () => {
  if (handoffCursor) void loadHandoffHistory(handoffCursor);
});

get('handoff-expiry').addEventListener('change', updateHandoffSelection);
get('handoff-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!selectedForHandoff.size || form.getAttribute('aria-busy') === 'true') return;
  const version = sessionVersion;
  form.setAttribute('aria-busy', 'true');
  updateHandoffSelection();
  const signature = selectionSignature;
  clearHandoffResult();
  setStatus(get('handoff-status'), 'Creating link…');
  try {
    creationKey ??= Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
    const { handoff, token } = await api('/api/handoffs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileIds: [...selectedForHandoff], expiresInHours: Number(get('handoff-expiry').value), creationKey }),
    });
    if (version !== sessionVersion) return;
    if (signature !== selectionSignature) {
      setStatus(get('handoff-status'), 'Your selection changed during creation. Review the handoff list before sharing.');
      void refreshHandoffs();
      return;
    }
    creationKey = undefined;
    const link = get('handoff-link');
    link.value = new URL('/receive.html#' + token, window.location.origin).href;
    link.dataset.handoffId = handoff.id;
    const names = new Map(storedFiles.map(file => [file.id, file.name]));
    get('handoff-link-summary').textContent = handoff.fileIds.map(id => names.get(id) ?? 'Unavailable file').join(', ')
      + ' · Expires ' + new Date(handoff.expiresAt).toLocaleString();
    get('handoff-link-panel').hidden = false;
    setStatus(get('handoff-status'), 'Link created. Copy it before leaving this page.');
    link.focus();
    void refreshHandoffs();
  } catch (error) {
    if (version !== sessionVersion) return;
    if (error.status === 401) showFileError(error);
    else {
      const count = selectedForHandoff.size;
      if (error.status === 404 || error.status === 409) await refreshFiles();
      if (version !== sessionVersion) return;
      if (error.status === 410) creationKey = undefined;
      const message = error instanceof TypeError ? 'Could not confirm link creation. Try Create handoff link again.' : error.message;
      setStatus(get('handoff-status'), message + (count > selectedForHandoff.size ? ' Unavailable selections were removed.' : ''), true);
    }
  } finally {
    form.removeAttribute('aria-busy');
    updateHandoffSelection();
  }
});

get('copy-handoff-link').addEventListener('click', async () => {
  const version = sessionVersion;
  const input = get('handoff-link');
  const value = input.value;
  try {
    await navigator.clipboard.writeText(value);
    if (version === sessionVersion && input.value === value) setStatus(get('handoff-status'), 'Link copied.');
  } catch {
    if (version !== sessionVersion || input.value !== value) return;
    input.select();
    setStatus(get('handoff-status'), 'Copy the selected link.');
  }
});

function restoreActionFocus(version, hadFocus, target = get('choose-files')) {
  if (version === sessionVersion && hadFocus && document.activeElement === document.body) {
    target.focus();
  }
}

async function downloadFile(file, link) {
  if (link.getAttribute('aria-busy') === 'true') return;
  const version = sessionVersion;
  const hadFocus = document.activeElement === link;
  link.setAttribute('aria-busy', 'true');
  try {
    const response = await fetch(link.href);
    if (!response.ok) {
      throw responseError(response.status, await response.json().catch(() => null));
    }
    const blob = await response.blob();
    if (version !== sessionVersion) return;
    const url = URL.createObjectURL(blob);
    const save = document.createElement('a');
    save.href = url;
    save.download = file.name;
    document.body.append(save);
    save.click();
    save.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    if (version !== sessionVersion) return;
    if (error.status) showFileError(error);
    else setStatus(fileStatus, 'Could not finish the download. Try again.', true);
    if (error.status !== 401) await refreshFiles();
  } finally {
    link.removeAttribute('aria-busy');
    restoreActionFocus(version, hadFocus);
  }
}

async function deleteFile(file, button) {
  const version = sessionVersion;
  const hadFocus = document.activeElement === button;
  if (!file.deleting && !window.confirm('Delete "' + file.name + '"?')) return;
  button.disabled = true;
  try {
    await api('/api/files/' + encodeURIComponent(file.id), { method: 'DELETE' });
    if (version !== sessionVersion) return;
    setStatus(fileStatus, 'Deleted ' + file.name + '.');
    await Promise.all([refreshFiles(), refreshHandoffs()]);
  } catch (error) {
    if (version !== sessionVersion) return;
    showFileError(error);
    if (error.status !== 401) await Promise.all([refreshFiles(), refreshHandoffs()]);
  } finally {
    button.disabled = false;
    restoreActionFocus(version, hadFocus, get(button.id) || get('choose-files'));
  }
}

async function handleSelection(files) {
  if (uploading || files.length === 0) return;
  const version = sessionVersion;
  const choose = get('choose-files');
  const hadFocus = document.activeElement === choose;
  uploading = true;
  choose.disabled = true;
  get('sign-out').disabled = true;
  const progress = get('progress-bar');
  const progressCard = get('upload-progress');
  progressCard.hidden = false;
  setStatus(fileStatus, '');
  const errors = [];
  const unconfirmed = [];
  let uploaded = 0;

  try {
    for (const [index, file] of files.entries()) {
      get('progress-label').textContent = 'Uploading ' + (index + 1) + ' of ' + files.length + ' · ' + file.name;
      progress.value = 0;
      if (maxFileSize && file.size > maxFileSize) {
        errors.push(file.name + ' exceeds the upload size limit.');
        continue;
      }
      const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      try {
        await uploadFile(file, operationId, percent => {
          if (version === sessionVersion) progress.value = percent;
        });
        if (version !== sessionVersion) return;
        uploaded++;
      } catch (error) {
        if (version !== sessionVersion) return;
        if (error.status === 401) return showFileError(error);
        if (error.outcomeUnknown) unconfirmed.push({ name: file.name, operationId });
        else errors.push(file.name + ': ' + error.message);
      }
    }
    if (unconfirmed.length) setStatus(fileStatus, 'Checking Stored files after the connection was interrupted…');
    const refreshed = await refreshFiles();
    if (version !== sessionVersion) return;
    const recovered = [];
    for (const file of unconfirmed) {
      const match = refreshed?.find(entry => entry.uploadOperationId === file.operationId && !entry.deleting);
      if (match) recovered.push(match.name + ': Upload confirmed in Stored files.');
      else errors.push(file.name + ': Upload outcome unknown. Refresh the page and check Stored files before retrying.');
    }
    const summary = uploaded ? 'Uploaded ' + uploaded + (uploaded === 1 ? ' file.' : ' files.') : '';
    setStatus(fileStatus, [summary, ...recovered, ...errors].filter(Boolean).join('\n'), errors.length > 0);
  } finally {
    uploading = false;
    choose.disabled = false;
    get('sign-out').disabled = false;
    progressCard.hidden = true;
    fileInput.value = '';
    restoreActionFocus(version, hadFocus);
  }
}

authForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = get('auth-submit');
  if (submit.disabled) return;
  const fields = Object.fromEntries(new FormData(authForm));
  let accountCreated = false;
  submit.disabled = true;
  submit.setAttribute('aria-busy', 'true');
  get('auth-switch').disabled = true;
  setStatus(authStatus, registerMode ? 'Creating account…' : 'Signing in…');
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  };
  try {
    if (registerMode) {
      await api('/api/auth/register', options);
      accountCreated = true;
      setAuthMode(false);
      setStatus(authStatus, 'Signing in…');
    }
    const user = await api('/api/auth/login', options);
    if (typeof user?.email !== 'string') throw new Error('The sign-in response was invalid.');
    authForm.reset();
    await showWorkspace(user, true);
  } catch (error) {
    if (accountCreated) {
      get('email').value = fields.email.trim().toLowerCase();
      get('password').value = '';
      setStatus(authStatus, 'Your account was created. Automatic sign-in failed. Enter your password to sign in.', true);
    } else {
      setStatus(authStatus, error instanceof TypeError ? 'Could not connect to the file server. Try again.' : error.message, true);
    }
    get('password').focus();
  } finally {
    submit.disabled = false;
    submit.removeAttribute('aria-busy');
    get('auth-switch').disabled = false;
  }
});

get('auth-switch').addEventListener('click', () => setAuthMode(!registerMode));
get('sign-out').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
    showSignIn('Signed out.');
  } catch (error) {
    showFileError(error);
  }
});
get('retry-file-list').addEventListener('click', async () => {
  const version = sessionVersion;
  const button = get('retry-file-list');
  const hadFocus = document.activeElement === button;
  await refreshFiles();
  restoreActionFocus(version, hadFocus, button.hidden ? get('choose-files') : button);
});
get('choose-files').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => handleSelection(Array.from(fileInput.files)));

uploadZone.addEventListener('dragover', event => {
  event.preventDefault();
  if (!uploading) uploadZone.classList.add('is-over');
});
uploadZone.addEventListener('dragleave', event => {
  if (!uploadZone.contains(event.relatedTarget)) uploadZone.classList.remove('is-over');
});
uploadZone.addEventListener('drop', event => {
  event.preventDefault();
  uploadZone.classList.remove('is-over');
  handleSelection(Array.from(event.dataTransfer.files));
});

const retryRegistration = get('retry-registration');
async function checkRegistration() {
  const info = get('registration-info');
  const switchMode = get('auth-switch');
  if (retryRegistration.disabled) return;
  const hadFocus = document.activeElement === retryRegistration;
  retryRegistration.disabled = true;
  setStatus(info, 'Checking account creation availability…');
  try {
    const metadata = await api('/api');
    if (typeof metadata?.registrationOpen !== 'boolean') throw new Error('Invalid registration availability.');
    switchMode.hidden = !metadata.registrationOpen;
    retryRegistration.hidden = true;
    setStatus(info, metadata.registrationOpen ? '' : 'Account creation is closed. Existing users can sign in.');
  } catch {
    setStatus(info, 'Could not check whether account creation is available. You can still sign in.');
    retryRegistration.hidden = false;
  } finally {
    retryRegistration.disabled = false;
    if (!authPanel.hidden && hadFocus && (document.activeElement === document.body || document.activeElement === retryRegistration)) {
      const target = !retryRegistration.hidden ? retryRegistration : switchMode.hidden ? get('email') : switchMode;
      target.focus();
    }
  }
}
retryRegistration.addEventListener('click', checkRegistration);
void checkRegistration();

api('/api/auth/me').then(showWorkspace).catch(error => {
  if (error.status === 401) showSignIn();
  else showSignIn('Could not connect to the file server. Try again shortly.', true);
});
