let cancelled = false;
const capability = location.hash.slice(1);
history.replaceState(null, '', '/');
const form = document.querySelector('#login');
const submit = document.querySelector('#submit');
const cancel = document.querySelector('#cancel');
const email = document.querySelector('#email');
const status = document.querySelector('#status');
const available = /^[A-Za-z0-9_-]{43}$/.test(capability);
submit.disabled = !available; cancel.disabled = !available;
if (available) status.textContent = 'Open the email link on this computer within five minutes.';
const post = (path, body) => fetch(path, { method: 'POST', mode: 'same-origin', credentials: 'omit',
  headers: { 'Content-Type': 'application/json', 'X-Jarvis-Launch': capability }, body: JSON.stringify(body) });
form.addEventListener('submit', async event => {
  event.preventDefault(); if (!available || submit.disabled) return;
  submit.disabled = true; email.disabled = true;
  const value = email.value.trim(); email.value = '';
  status.textContent = 'Requesting your sign-in link…';
  try {
    const response = await post('/email', { email: value });
    if (cancelled) return;
    status.textContent = response.ok ? 'If this account can sign in, a link is on its way. Open it on this computer.'
      : 'Sign-in could not continue. Return to the desktop launcher and start again.';
  } catch { if (cancelled) return; status.textContent = 'The desktop connection closed. Return to the launcher to start again.'; }
});
cancel.addEventListener('click', async () => {
  if (!available || cancel.disabled) return;
  cancelled = true; cancel.disabled = true; submit.disabled = true; email.disabled = true; email.value = '';
  try {
    const response = await post('/cancel', {});
    if (!response.ok || (await response.json()).status !== 'cancelled') throw new Error();
    status.textContent = 'Sign-in cancelled. You can close this tab.';
  } catch { status.textContent = 'Cancellation could not be confirmed. Stop the desktop launcher to end this attempt.'; }
});
