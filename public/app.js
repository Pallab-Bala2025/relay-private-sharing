import { MAX_FILE_BYTES, safeName, toBase64 } from './crypto.js';

const $ = selector => document.querySelector(selector);
const state = { files: [], filter: 'all', busy: false, syncing: false, ready: false, controller: null, revision: 0 };
const RECEIPTS_KEY = 'relay-public-upload-receipts-v1';
let receipts = {};
let toastTimer;
let retryAfter = 0;
try { receipts = JSON.parse(localStorage.getItem(RECEIPTS_KEY) || '{}'); if (!receipts || typeof receipts !== 'object' || Array.isArray(receipts)) receipts = {}; } catch { receipts = {}; }
// Old private links never publish their files or keys to the public board.
if (location.hash) history.replaceState(null, '', location.pathname);
try { sessionStorage.removeItem('relay-room-v1'); } catch { /* Storage may be disabled. */ }

function notify(message, error = false) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.toggle('error', error);
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 7000 : 4000);
}
function rememberUpload(file) {
  receipts[file.id] = { token: file.deleteToken, expiresAt: file.expiresAt };
  for (const [id, receipt] of Object.entries(receipts)) if (!receipt || receipt.expiresAt <= Date.now()) delete receipts[id];
  try { localStorage.setItem(RECEIPTS_KEY, JSON.stringify(receipts)); } catch { /* Keep deletion capability for this visit in memory. */ }
}
function forgetUpload(id) {
  delete receipts[id];
  try { localStorage.setItem(RECEIPTS_KEY, JSON.stringify(receipts)); } catch { /* No persistent storage. */ }
}
async function request(path, options = {}) {
  const response = await fetch(path, { ...options, cache: 'no-store', credentials: 'omit', signal: options.signal || AbortSignal.timeout(30000) });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'The transfer could not be completed. Please try again.');
    error.status = response.status;
    if (response.status === 429) retryAfter = Date.now() + 60000;
    throw error;
  }
  return response;
}
function sizeLabel(bytes) { return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`; }
function category(file) {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  return /\.(pdf|docx?|xlsx?|pptx?|txt|csv|md|rtf|odt)$/i.test(file.name) ? 'document' : 'other';
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`); svg.append(use); svg.setAttribute('aria-hidden', 'true'); return svg;
}
function setBusy(busy) {
  state.busy = busy;
  $('#dropzone').classList.toggle('busy', busy);
  $('#dropzone').setAttribute('aria-disabled', String(busy));
  $('#file-input').disabled = busy;
  $('#refresh').disabled = busy;
  document.querySelectorAll('.file-row button').forEach(button => { button.disabled = busy; });
}
function connectionStatus(connected) {
  state.ready = connected;
  $('#connection-status').textContent = connected ? 'Connected to the shared space' : 'Connecting to the shared space…';
  $('#sync-status').replaceChildren(Object.assign(document.createElement('span'), { className: 'tiny-dot' }), document.createTextNode(connected ? 'Auto-sync on' : 'Reconnecting…'));
}
function renderFiles() {
  $('#file-count').textContent = String(state.files.length);
  $('#storage-used').textContent = `${sizeLabel(state.files.reduce((total, file) => total + file.size, 0))} / 500 MB`;
  const filtered = state.files.filter(file => state.filter === 'all' || category(file) === state.filter);
  $('#empty-state').hidden = filtered.length > 0;
  $('#empty-state h3').textContent = state.files.length ? 'Nothing in this category yet.' : 'A fresh start for your files.';
  $('#empty-state p').textContent = state.files.length ? 'Try another filter or add a file above.' : 'Upload on either device. It will appear here automatically.';
  const list = $('#files-list'); list.replaceChildren();
  for (const file of filtered) {
    const row = document.createElement('div'); row.className = 'file-row';
    const type = category(file);
    const tile = document.createElement('span'); tile.className = `file-icon ${type}`; tile.append(icon(type === 'document' || type === 'other' ? 'file' : type));
    const info = document.createElement('div'); info.className = 'file-info';
    const name = document.createElement('div'); name.className = 'file-name'; name.textContent = file.name; name.title = file.name;
    const meta = document.createElement('div'); meta.className = 'file-meta';
    const own = Boolean(receipts[file.id]?.token);
    meta.textContent = `${sizeLabel(file.size)} · ${own ? 'Uploaded here' : 'Public upload'} · Expires ${new Date(file.expiresAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
    info.append(name, meta);
    const badge = document.createElement('span'); badge.className = 'file-state'; badge.textContent = 'Public';
    const download = document.createElement('button'); download.className = 'icon-button'; download.setAttribute('aria-label', `Download ${file.name}`); download.title = `Download ${file.name}`; download.append(icon('download')); download.disabled = state.busy;
    download.addEventListener('click', () => downloadFile(file));
    row.append(tile, info, badge, download);
    if (own) {
      const remove = document.createElement('button'); remove.className = 'icon-button delete-file'; remove.setAttribute('aria-label', `Remove ${file.name}`); remove.title = 'Remove your upload for everyone'; remove.append(icon('trash')); remove.disabled = state.busy;
      remove.addEventListener('click', () => removeFile(file)); row.append(remove);
    }
    list.append(row);
  }
}
async function syncFiles(manual = false) {
  if (state.syncing || state.busy || Date.now() < retryAfter) return;
  state.syncing = true;
  const revision = state.revision;
  try {
    const data = await (await request('/api/shared')).json();
    if (state.busy || revision !== state.revision) return;
    const changed = JSON.stringify(state.files) !== JSON.stringify(data.files);
    state.files = data.files;
    if (changed) renderFiles();
    connectionStatus(true);
    if (manual) notify('The shared space is up to date.');
  } catch (error) {
    connectionStatus(false);
    if (manual) notify(error.message, true);
  } finally { state.syncing = false; }
}
function sendFile(id, file, signal, progress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/shared/files/${id}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Metadata', toBase64(new TextEncoder().encode(JSON.stringify({ name: safeName(file.name), size: file.size, type: String(file.type).slice(0, 120) }))));
    xhr.timeout = 120000;
    xhr.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total * 100); };
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.onload = () => {
      let data = {}; try { data = JSON.parse(xhr.responseText); } catch { /* Generic error below. */ }
      xhr.status >= 200 && xhr.status < 300 ? resolve(data) : reject(new Error(data.error || 'Upload failed. Please try again.'));
    };
    xhr.onerror = () => reject(new Error('Connection lost. Please try the upload again.'));
    xhr.ontimeout = () => reject(new Error('The upload timed out. Try a smaller file or a faster connection.'));
    xhr.onabort = () => reject(new DOMException('Upload cancelled.', 'AbortError'));
    if (signal.aborted) reject(new DOMException('Upload cancelled.', 'AbortError')); else xhr.send(file);
  });
}
async function uploadFiles(files) {
  if (state.busy || !files.length) return;
  if (!globalThis.isSecureContext) { notify('Open Relay using HTTPS to share files.', true); return; }
  if (files.some(file => file.size > MAX_FILE_BYTES)) { notify('Each file can be up to 100 MB. Please choose smaller files.', true); return; }
  if (files.length + state.files.length > 20) { notify('The shared space can hold up to 20 files.', true); return; }
  setBusy(true); state.revision++; state.controller = new AbortController();
  $('#upload-progress').hidden = false;
  let completed = 0;
  try {
    for (const file of files) {
      state.controller.signal.throwIfAborted();
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
      $('#progress-text').textContent = `Uploading ${file.name}…`;
      $('#progress-bar').value = 0;
      const result = await sendFile(id, file, state.controller.signal, value => { $('#progress-bar').value = value; });
      rememberUpload(result);
      const { deleteToken, ...publicFile } = result;
      state.files.push(publicFile); completed++; renderFiles();
    }
    notify(`${completed === 1 ? 'Your file is' : `${completed} files are`} public and available on every device.`);
  } catch (error) { notify(error.name === 'AbortError' ? `Upload cancelled.${completed ? ` ${completed} file(s) already shared.` : ''}` : error.message, error.name !== 'AbortError'); }
  finally { state.controller = null; setBusy(false); $('#upload-progress').hidden = true; $('#file-input').value = ''; await syncFiles(); }
}
async function downloadFile(file) {
  if (state.busy) return;
  setBusy(true);
  try {
    notify(`Downloading ${file.name}…`);
    const response = await request(`/api/shared/files/${file.id}`, { signal: AbortSignal.timeout(120000) });
    const blob = await response.blob();
    if (blob.size !== file.size) throw new Error('The download was incomplete. Please try again.');
    const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = safeName(file.name); document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notify('Your download is ready.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
}
async function removeFile(file) {
  if (state.busy || !receipts[file.id]?.token) return;
  setBusy(true); state.revision++;
  try {
    await request(`/api/shared/files/${file.id}`, { method: 'DELETE', headers: { 'X-Delete-Token': receipts[file.id].token } });
    forgetUpload(file.id); state.files = state.files.filter(item => item.id !== file.id); renderFiles(); notify('Your upload was removed from the shared space.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
}
document.querySelectorAll('[data-dialog]').forEach(button => button.addEventListener('click', () => $(`#${button.dataset.dialog}`).showModal()));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } }));
$('#nav-transfers').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
$('#file-input').addEventListener('change', event => uploadFiles([...event.target.files]));
$('#dropzone').addEventListener('keydown', event => { if ((event.key === 'Enter' || event.key === ' ') && !state.busy) { event.preventDefault(); $('#file-input').click(); } });
for (const type of ['dragenter', 'dragover']) $('#dropzone').addEventListener(type, event => { event.preventDefault(); if (!state.busy) $('#dropzone').classList.add('dragging'); });
$('#dropzone').addEventListener('dragleave', () => $('#dropzone').classList.remove('dragging'));
$('#dropzone').addEventListener('drop', event => { event.preventDefault(); $('#dropzone').classList.remove('dragging'); uploadFiles([...event.dataTransfer.files]); });
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
$('#cancel-upload').addEventListener('click', () => state.controller?.abort());
$('#refresh').addEventListener('click', () => syncFiles(true));
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  state.filter = button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(tab => { const selected = tab === button; tab.classList.toggle('selected', selected); tab.setAttribute('aria-pressed', String(selected)); });
  renderFiles();
}));
window.addEventListener('beforeunload', event => { if (state.busy) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFiles(); });
window.addEventListener('online', () => { retryAfter = 0; syncFiles(); });
window.addEventListener('storage', event => {
  if (event.key !== RECEIPTS_KEY) return;
  try { const value = JSON.parse(event.newValue || '{}'); receipts = value && typeof value === 'object' && !Array.isArray(value) ? value : {}; renderFiles(); } catch { /* Ignore malformed local storage. */ }
});
setInterval(() => { if (!document.hidden) syncFiles(); }, 3000);
if (globalThis.isSecureContext) syncFiles();
else { $('#context-notice').textContent = 'Use an HTTPS address to upload and download files safely in transit.'; $('#context-notice').hidden = false; $('#file-input').disabled = true; }
