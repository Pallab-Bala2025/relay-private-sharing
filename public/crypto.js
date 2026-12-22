// Native Web Crypto only. Each file gets an independent random 96-bit IV.
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_ENVELOPE_BYTES = MAX_FILE_BYTES + 8192;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function toBase64(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
export function fromBase64(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
export function randomSecret(bytes = 32) { return toBase64(crypto.getRandomValues(new Uint8Array(bytes))); }
export function importKey(secret) {
  return crypto.subtle.importKey('raw', fromBase64(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function encryptDescriptor(file, key, roomId, fileId) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify({ name: safeName(file.name), size: file.size, type: String(file.type).slice(0, 120) }));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`relay-meta-v1:${roomId}:${fileId}`) }, key, data);
  const combined = new Uint8Array(12 + encrypted.byteLength);
  combined.set(iv); combined.set(new Uint8Array(encrypted), 12);
  return toBase64(combined);
}
export async function decryptDescriptor(value, key, roomId, fileId) {
  const data = fromBase64(value);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData: encoder.encode(`relay-meta-v1:${roomId}:${fileId}`) }, key, data.slice(12));
  const metadata = JSON.parse(decoder.decode(plain));
  if (typeof metadata.name !== 'string' || !Number.isSafeInteger(metadata.size) || metadata.size < 0 || metadata.size > MAX_FILE_BYTES) throw new Error('Invalid file metadata.');
  return { name: safeName(metadata.name), size: metadata.size, type: typeof metadata.type === 'string' ? metadata.type.slice(0, 120) : '' };
}
export function safeName(name) {
  return String(name).replace(/[\u0000-\u001f\u007f/\\<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_').slice(0, 180) || 'download';
}
export async function encryptFile(file, key, roomId, fileId) {
  if (file.size > MAX_FILE_BYTES) throw new Error('Each file can be up to 100 MB.');
  const metadata = encoder.encode(JSON.stringify({ name: safeName(file.name), size: file.size, type: String(file.type).slice(0, 120) }));
  const plain = new Uint8Array(4 + metadata.length + file.size);
  new DataView(plain.buffer).setUint32(0, metadata.length);
  plain.set(metadata, 4);
  plain.set(new Uint8Array(await file.arrayBuffer()), 4 + metadata.length);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`relay-v1:${roomId}:${fileId}`) }, key, plain);
  return new Blob([iv, encrypted], { type: 'application/octet-stream' });
}
export async function decryptFile(buffer, key, roomId, fileId) {
  if (buffer.byteLength < 32 || buffer.byteLength > MAX_ENVELOPE_BYTES) throw new Error('Invalid encrypted file.');
  const data = new Uint8Array(buffer);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData: encoder.encode(`relay-v1:${roomId}:${fileId}`) }, key, data.slice(12));
  const length = new DataView(plain).getUint32(0);
  if (length > 4096 || length + 4 > plain.byteLength) throw new Error('Invalid file metadata.');
  const metadata = JSON.parse(decoder.decode(new Uint8Array(plain, 4, length)));
  const contents = plain.slice(4 + length);
  if (!Number.isSafeInteger(metadata.size) || metadata.size !== contents.byteLength || metadata.size > MAX_FILE_BYTES || typeof metadata.name !== 'string') throw new Error('Invalid file metadata.');
  // Download as an attachment; never render uploaded active content in this origin.
  return { name: safeName(metadata.name), size: metadata.size, blob: new Blob([contents], { type: 'application/octet-stream' }) };
}
