import { MAX_FILE_BYTES, encryptFile, decryptFile, encryptDescriptor, decryptDescriptor, importKey, randomSecret } from './crypto.js';

const $ = selector => document.querySelector(selector);
const state = { room: null, key: null, files: [], filter: 'all', busy: false, syncing: false, generation: 0, controller: null };
const SESSION_KEY = 'relay-room-v1';
let creating = null;
let toastTimer;
const initialFragment = location.hash;
if (initialFragment) history.replaceState(null, '', location.pathname);

function notify(message, error = false) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.toggle('error', error);
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 7000 : 4000);
}
function notice(message) { $('#context-notice').textContent = message; $('#context-notice').hidden = !message; }
function persist(room) {
  try { room ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(room)) : sessionStorage.removeItem(SESSION_KEY); } catch { /* Transfer still works without browser storage. */ }
}
function credentials(value) {
  if (!value || !/^[a-f0-9]{32}$/.test(value.id) || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || !/^[A-Za-z0-9_-]{43}$/.test(value.secret)) throw new Error('That private link is incomplete. Copy the entire link from your other device.');
  return { id: value.id, token: value.token, secret: value.secret };
}
function parseLink(text) {
  let url;
  try { url = new URL(text.trim()); } catch { throw new Error('Paste a complete private Relay link.'); }
  if (url.origin !== location.origin || url.pathname !== '/' || url.username || url.password) throw new Error('This link belongs to a different website. Use the same Relay address on both devices.');
  const params = new URLSearchParams(url.hash.slice(1));
  return credentials({ id: params.get('room'), token: params.get('token'), secret: params.get('key') });
}
function privateLink() {
  if (!state.room) throw new Error('Create a transfer room first.');
  return `${location.origin}/#${new URLSearchParams({ room: state.room.id, token: state.room.token, key: state.room.secret })}`;
}
async function request(path, options = {}, room = state.room) {
  const response = await fetch(path, { ...options, cache: 'no-store', credentials: 'omit', headers: { ...(room ? { Authorization: `Bearer ${room.token}` } : {}), ...options.headers } });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'The transfer could not be completed. Please try again.');
    error.status = response.status;
    throw error;
  }
  return response;
}
const roomPath = (room = state.room) => `/api/rooms/${room.id}`;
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
  for (const id of ['file-input', 'open-join', 'end-room', 'refresh', 'confirm-end', 'create-room']) $(`#${id}`).disabled = busy;
  $('#expiry').disabled = busy || Boolean(state.room);
  document.querySelectorAll('.file-row button').forEach(button => { button.disabled = busy; });
}
function renderRoom() {
  const connected = Boolean(state.room);
  $('#create-room').hidden = connected;
  $('#room-controls').hidden = !connected;
  $('#end-room').hidden = !connected;
  $('#expiry').disabled = connected;
  $('#sync-status').replaceChildren(Object.assign(document.createElement('span'), { className: 'tiny-dot' }), document.createTextNode(connected ? 'Room connected' : 'Ready when you are'));
  renderClock();
}
function renderClock() {
  if (!state.room) return;
  const minutes = Math.ceil((state.room.expiresAt - Date.now()) / 60000);
  $('#expires-label').textContent = minutes > 60 ? `${Math.ceil(minutes / 60)}h left` : `${Math.max(0, minutes)}m left`;
  if (minutes <= 0 && !state.busy) { clearRoom(); notice('This room has expired and its files are no longer available. Add files to start a new transfer.'); }
}
function renderFiles() {
  $('#file-count').textContent = String(state.files.length);
  const filtered = state.files.filter(file => state.filter === 'all' || category(file) === state.filter);
  $('#empty-state').hidden = filtered.length > 0;
  $('#empty-state h3').textContent = state.files.length ? 'Nothing in this category yet.' : 'A fresh start for your files.';
  $('#empty-state p').textContent = state.files.length ? 'Try another filter or add a file above.' : 'Add a file above. It’ll be waiting here on both devices.';
  const list = $('#files-list'); list.replaceChildren();
  for (const file of filtered) {
    const row = document.createElement('div'); row.className = 'file-row';
    const type = category(file);
    const tile = document.createElement('span'); tile.className = `file-icon ${type}`; tile.append(icon(type === 'document' || type === 'other' ? 'file' : type));
    const info = document.createElement('div'); info.className = 'file-info';
    const name = document.createElement('div'); name.className = 'file-name'; name.textContent = file.name; name.title = file.name;
    const meta = document.createElement('div'); meta.className = 'file-meta'; meta.textContent = `${sizeLabel(file.size)} · Added ${new Date(file.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    info.append(name, meta);
    const badge = document.createElement('span'); badge.className = 'file-state'; badge.append(icon('lock'), document.createTextNode('Encrypted'));
    const download = document.createElement('button'); download.className = 'icon-button'; download.setAttribute('aria-label', `Download ${file.name}`); download.title = `Download ${file.name}`; download.append(icon('download')); download.disabled = state.busy;
    download.addEventListener('click', () => downloadFile(file));
    const remove = document.createElement('button'); remove.className = 'icon-button delete-file'; remove.setAttribute('aria-label', `Remove ${file.name}`); remove.title = 'Remove from both devices'; remove.append(icon('trash')); remove.disabled = state.busy;
    remove.addEventListener('click', () => removeFile(file));
    row.append(tile, info, badge, download, remove); list.append(row);
  }
}
function clearRoom() {
  state.generation++; state.room = null; state.key = null; state.files = []; persist(null); renderRoom(); renderFiles();
}
async function applyListing(data, room, key) {
  const files = await Promise.all(data.files.map(async file => {
    try { return { ...file, ...await decryptDescriptor(file.descriptor, key, room.id, file.id) }; }
    catch { return { ...file, name: 'Unreadable encrypted file', size: file.bytes, type: '' }; }
  }));
  return files;
}
async function joinRoom(room) {
  const key = await importKey(room.secret);
  const data = await (await request(roomPath(room), {}, room)).json();
  const files = await applyListing(data, room, key);
  state.generation++; state.room = { ...room, expiresAt: data.expiresAt }; state.key = key; state.files = files;
  persist(state.room); renderRoom(); renderFiles();
}
async function ensureRoom() {
  if (state.room) return state.room;
  if (creating) return creating;
  creating = (async () => {
    $('#create-room').disabled = true;
    try {
      const secret = randomSecret();
      const key = await importKey(secret);
      const data = await (await request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ttlMinutes: Number($('#expiry').value) }) }, null)).json();
      state.generation++; state.room = { ...data, secret }; state.key = key; state.files = [];
      persist(state.room); renderRoom(); renderFiles();
      notify('Your private room is ready. Copy the link to your other device.');
      return state.room;
    } finally { $('#create-room').disabled = false; creating = null; }
  })();
  return creating;
}
async function syncRoom(manual = false) {
  if (!state.room || state.syncing || state.busy) { if (manual && !state.room) notify('Add files or create a link to start your transfer.'); return; }
  state.syncing = true;
  const generation = state.generation, room = state.room, key = state.key;
  try {
    const data = await (await request(roomPath(room), {}, room)).json();
    const files = await applyListing(data, room, key);
    if (generation !== state.generation || state.busy) return;
    const changed = JSON.stringify(state.files) !== JSON.stringify(files);
    state.files = files;
    if (changed) renderFiles();
    renderRoom();
    if (manual) notify('Your transfer space is up to date.');
  } catch (error) {
    if (generation !== state.generation) return;
    if (error.status === 404) { clearRoom(); notice('This room is closed or expired. Start a new room to keep sharing.'); }
    else { $('#sync-status').textContent = 'Reconnecting…'; if (manual) notify(error.message, true); }
  } finally { state.syncing = false; }
}
function uploadEncrypted(room, id, blob, descriptor, signal, progress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${roomPath(room)}/files/${id}`);
    xhr.setRequestHeader('Authorization', `Bearer ${room.token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Metadata', descriptor);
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
    if (signal.aborted) reject(new DOMException('Upload cancelled.', 'AbortError')); else xhr.send(blob);
  });
}
async function uploadFiles(files) {
  if (state.busy || !files.length) return;
  if (!globalThis.isSecureContext || !crypto.subtle) { notify('Open Relay using HTTPS to encrypt and share files.', true); return; }
  if (files.some(file => file.size > MAX_FILE_BYTES)) { notify('Each file can be up to 100 MB. Please choose smaller files.', true); return; }
  if (files.length + state.files.length > 20) { notify('A transfer room can hold up to 20 files.', true); return; }
  setBusy(true); state.controller = new AbortController();
  $('#upload-progress').hidden = false;
  let completed = 0;
  try {
    const room = await ensureRoom();
    for (const file of files) {
      state.controller.signal.throwIfAborted();
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
      $('#progress-text').textContent = `Encrypting ${file.name}…`;
      $('#progress-bar').value = 0;
      const encrypted = await encryptFile(file, state.key, room.id, id);
      const descriptor = await encryptDescriptor(file, state.key, room.id, id);
      state.controller.signal.throwIfAborted();
      $('#progress-text').textContent = `Sending ${file.name}…`;
      const result = await uploadEncrypted(room, id, encrypted, descriptor, state.controller.signal, value => { $('#progress-bar').value = value; });
      completed++;
      state.files.push({ ...result, descriptor, ...await decryptDescriptor(descriptor, state.key, room.id, id) });
      renderFiles();
    }
    notify(`${completed === 1 ? 'Your file is' : `${completed} files are`} ready on your other device.`);
  } catch (error) { notify(error.name === 'AbortError' ? `Upload cancelled.${completed ? ` ${completed} file(s) already shared.` : ''}` : error.message, error.name !== 'AbortError'); }
  finally { state.controller = null; setBusy(false); $('#upload-progress').hidden = true; $('#file-input').value = ''; await syncRoom(); }
}
async function downloadFile(file) {
  if (state.busy) return;
  setBusy(true);
  try {
    notify(`Downloading and decrypting ${file.name}…`);
    const response = await request(`${roomPath()}/files/${file.id}`);
    const result = await decryptFile(await response.arrayBuffer(), state.key, state.room.id, file.id);
    const url = URL.createObjectURL(result.blob);
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = result.name; document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notify('Decrypted. Your download is ready.');
  } catch (error) { notify(error.name === 'OperationError' ? 'This file could not be verified or decrypted. Download stopped.' : error.message, true); }
  finally { setBusy(false); }
}
async function removeFile(file) {
  if (state.busy) return;
  setBusy(true);
  try {
    await request(`${roomPath()}/files/${file.id}`, { method: 'DELETE' });
    state.files = state.files.filter(item => item.id !== file.id); renderFiles(); notify('File removed from this room on both devices.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
}
async function copyLink() {
  try { await navigator.clipboard.writeText(privateLink()); notify('Private link copied. Open it on your other device.'); }
  catch { $('#visible-link').value = privateLink(); if (!$('#link-dialog').open) $('#link-dialog').showModal(); $('#visible-link').focus(); $('#visible-link').select(); }
}

document.querySelectorAll('[data-dialog]').forEach(button => button.addEventListener('click', () => $(`#${button.dataset.dialog}`).showModal()));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } }));
$('#nav-transfers').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
$('#create-room').addEventListener('click', async () => {
  if (state.busy) return;
  setBusy(true);
  try { await ensureRoom(); } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
$('#copy-link').addEventListener('click', copyLink);
$('#copy-visible-link').addEventListener('click', copyLink);
$('#share-link').addEventListener('click', async () => {
  try {
    if (navigator.share) await navigator.share({ title: 'Join my private Relay transfer', text: 'Open this private link on your other device.', url: privateLink() });
    else { $('#visible-link').value = privateLink(); $('#link-dialog').showModal(); }
  } catch (error) { if (error.name !== 'AbortError') notify('Sharing is unavailable. Use Copy private link.', true); }
});
$('#open-join').addEventListener('click', () => { $('#join-error').textContent = ''; $('#join-link').value = ''; $('#join-dialog').showModal(); });
$('#join-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (state.busy) return;
  const button = $('#join-form button[type="submit"]'); button.disabled = true;
  setBusy(true);
  try {
    const room = parseLink($('#join-link').value);
    await joinRoom(room); $('#join-dialog').close(); $('#join-link').value = '';
    notify('Connected. You can now send and receive files.');
  } catch (error) { $('#join-error').textContent = error.message; }
  finally { button.disabled = false; setBusy(false); }
});
$('#file-input').addEventListener('change', event => uploadFiles([...event.target.files]));
$('#dropzone').addEventListener('keydown', event => { if ((event.key === 'Enter' || event.key === ' ') && !state.busy) { event.preventDefault(); $('#file-input').click(); } });
for (const type of ['dragenter', 'dragover']) $('#dropzone').addEventListener(type, event => { event.preventDefault(); if (!state.busy) $('#dropzone').classList.add('dragging'); });
$('#dropzone').addEventListener('dragleave', () => $('#dropzone').classList.remove('dragging'));
$('#dropzone').addEventListener('drop', event => { event.preventDefault(); $('#dropzone').classList.remove('dragging'); uploadFiles([...event.dataTransfer.files]); });
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
$('#cancel-upload').addEventListener('click', () => state.controller?.abort());
$('#refresh').addEventListener('click', () => syncRoom(true));
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  state.filter = button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(tab => { const selected = tab === button; tab.classList.toggle('selected', selected); tab.setAttribute('aria-pressed', String(selected)); });
  renderFiles();
}));
$('#end-room').addEventListener('click', () => $('#end-dialog').showModal());
$('#confirm-end').addEventListener('click', async () => {
  if (state.busy || !state.room) return;
  setBusy(true);
  try { await request(roomPath(), { method: 'DELETE' }); clearRoom(); $('#end-dialog').close(); notify('Transfer ended. The room and its files have been deleted.'); }
  catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
window.addEventListener('beforeunload', event => { if (state.busy) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncRoom(); });
setInterval(() => { renderClock(); if (!document.hidden) syncRoom(); }, 5000);

async function initialize() {
  if (!globalThis.isSecureContext || !crypto.subtle) {
    notice('A secure HTTPS connection is required. Open this app on a trusted HTTPS address to share files.');
    for (const id of ['create-room', 'open-join', 'file-input']) $(`#${id}`).disabled = true;
    return;
  }
  if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) notice('Local preview · To connect your phone, host Relay at an HTTPS address that both devices can open. A localhost link works only on this computer.');
  let saved;
  try {
    if (initialFragment) saved = parseLink(`${location.origin}/${initialFragment}`);
    else { const stored = sessionStorage.getItem(SESSION_KEY); if (stored) saved = credentials(JSON.parse(stored)); }
    if (saved) { setBusy(true); await joinRoom(saved); }
  } catch (error) { persist(null); notice(error.message || 'This transfer is unavailable. Start a new room to continue.'); }
  finally { setBusy(false); }
}
initialize();
