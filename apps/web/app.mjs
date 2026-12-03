const STORAGE_KEY = 'lj-preview-settings-v1';
const DEFAULT_NAME = 'Player';
export function previewSettings(value) {
  return {
    displayName: typeof value?.displayName === 'string' && value.displayName.trim()
      ? value.displayName.trim().slice(0, 64) : DEFAULT_NAME,
    recordingExample: value?.recordingExample === true,
  };
}
export function loadPreview(storage) {
  try { return previewSettings(JSON.parse(storage.getItem(STORAGE_KEY))); }
  catch { return previewSettings(null); }
}
export function savePreview(storage, value) {
  const settings = previewSettings(value);
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  return settings;
}
export function clearPreview(storage) {
  storage.removeItem(STORAGE_KEY);
  // Remove the legacy demo flag as well; it never authorized collector recording.
  storage.removeItem('lj-local-consent');
  return previewSettings(null);
}
export function exportPreview(value) {
  return { schemaVersion: 1, kind: 'browser_preview_settings', settings: previewSettings(value),
    note: 'Contains browser preview settings only. No account data or collector captures are included. Recording consent must be granted separately in the collector.' };
}
function startPreview() {
  const pages = [...document.querySelectorAll('[data-page]')];
  const nav = [...document.querySelectorAll('[data-route]')];
  const modal = document.querySelector('dialog[data-modal]');
  let storage;
  try { storage = window.localStorage; } catch { /* Browser storage may be blocked. */ }
  const state = { step: 1, settings: loadPreview(storage) };
  function route() {
    const key = location.hash.replace('#', '') || 'overview';
    const page = pages.find(node => node.dataset.page === key) ?? pages[0];
    pages.forEach(node => node.classList.toggle('hidden', node !== page));
    nav.forEach(link => link.classList.toggle('active', link.dataset.route === page.dataset.page));
    const label = document.querySelector('[data-page-label]');
    if (label) label.textContent = page.dataset.page.toUpperCase();
  }
  function renderSettings() {
    document.querySelectorAll('[data-preview-name]').forEach(node => { node.textContent = state.settings.displayName; });
    document.querySelectorAll('[data-preview-avatar]').forEach(node => { node.textContent = Array.from(state.settings.displayName)[0].toUpperCase(); });
    document.querySelector('#name').value = state.settings.displayName;
    document.querySelectorAll('[data-consent], [data-onboarding-consent]').forEach(input => { input.checked = state.settings.recordingExample; });
    document.querySelector('[data-privacy-status]').textContent = 'Preview settings only. This page cannot grant recording consent or inspect or delete collector captures.';
  }
  function saveStatus(message) {
    document.querySelectorAll('[data-save-status], [data-onboarding-save-status]').forEach(node => { node.textContent = message; });
  }
  function persist(settings) {
    try {
      state.settings = savePreview(storage, settings);
      renderSettings();
      saveStatus('Preview settings saved in this browser. No collector consent is granted.');
      return true;
    } catch {
      saveStatus('Could not save: browser storage is unavailable.');
      renderSettings();
      return false;
    }
  }
  function showStep(step) {
    state.step = Math.min(3, Math.max(1, step));
    document.querySelectorAll('[data-step]').forEach(node => node.classList.toggle('hidden', Number(node.dataset.step) !== state.step));
    document.querySelectorAll('[data-dot]').forEach(node => node.classList.toggle('current', Number(node.dataset.dot) === state.step));
    document.querySelector('[data-step-number]').textContent = String(state.step);
    document.querySelector('[data-next]').textContent = state.step === 3 ? 'Close' : 'Continue';
    document.querySelector('[data-onboarding-consent]').checked = state.settings.recordingExample;
  }
  function download(name, value) {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  document.addEventListener('click', event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    if (action === 'onboarding') { showStep(1); modal?.showModal(); }
    if (action === 'close') modal?.close();
    if (action === 'next') {
      if (state.step === 2 && !persist({ ...state.settings, recordingExample: document.querySelector('[data-onboarding-consent]').checked })) return;
      state.step === 3 ? modal?.close() : showStep(state.step + 1);
    }
    if (action === 'dismiss') event.target.closest('.notice')?.remove();
    if (action === 'save') persist({ ...state.settings, displayName: document.querySelector('#name').value });
    if (action === 'export') download('league-jarvis-preview-settings.json', exportPreview(state.settings));
    if (action === 'revoke') {
      try {
        state.settings = clearPreview(storage); renderSettings();
        document.querySelector('[data-privacy-status]').textContent = 'Browser preview settings cleared. Collector captures and account data are unaffected.';
        document.querySelector('[data-save-status]').textContent = 'Browser preview settings cleared.';
      } catch {
        state.settings = loadPreview(storage); renderSettings();
        document.querySelector('[data-privacy-status]').textContent = 'Could not clear all preview settings: browser storage is unavailable. Collector captures and account data are unaffected.';
      }
    }
    if (action === 'profile') location.hash = 'settings';
  });
  document.querySelectorAll('[data-consent]').forEach(input => input.addEventListener('change', event => persist({ ...state.settings, recordingExample: event.target.checked })));
  window.addEventListener('hashchange', route);
  renderSettings(); route();
}
if (typeof document !== 'undefined') startPreview();
