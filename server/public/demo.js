const start = document.getElementById('start-demo');
const statusBox = document.getElementById('demo-status');

window.addEventListener('pageshow', event => {
  if (event.persisted) {
    start.disabled = false;
    start.removeAttribute('aria-busy');
    statusBox.hidden = true;
  }
});

start.addEventListener('click', async () => {
  if (start.disabled) return;
  start.disabled = true;
  start.setAttribute('aria-busy', 'true');
  statusBox.hidden = false;
  statusBox.classList.remove('is-error');
  statusBox.textContent = 'Preparing your sample handoff…';
  try {
    const response = await fetch('/api/demo', { method: 'POST', headers: { 'X-Requested-With': 'FileServer' } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Could not start the sample. Try again.');
    window.location.assign('/receive.html#' + result.token);
  } catch (error) {
    statusBox.textContent = error instanceof TypeError || error instanceof SyntaxError
      ? 'Could not connect to the sample. Try again.' : error.message;
    statusBox.classList.add('is-error');
    start.disabled = false;
    start.removeAttribute('aria-busy');
    start.focus();
  }
});
