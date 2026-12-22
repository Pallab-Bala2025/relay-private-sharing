import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, runtimeConfig } from '../server.mjs';
import { encryptFile, decryptFile, encryptDescriptor, decryptDescriptor, importKey, randomSecret, MAX_FILE_BYTES, MAX_ENVELOPE_BYTES } from '../public/crypto.js';
import { randomBytes } from 'node:crypto';
import http from 'node:http';

const origin = 'http://localhost:3000';
async function fixture(t, options = {}) {
  const app = await createApp({ origin, ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.close());
  const call = async (path, options = {}) => {
    const body = options.body instanceof Blob ? Buffer.from(await options.body.arrayBuffer()) : options.body;
    return new Promise((resolve, reject) => {
      const req = http.request(url + path, { method: options.method || 'GET', headers: { Host: 'localhost:3000', ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...options.headers } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
        res.on('error', reject);
      });
      req.on('error', reject); req.end(body);
    });
  };
  const create = async (ttlMinutes = 60) => {
    const res = await call('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ttlMinutes }) });
    assert.equal(res.status, 201); return res.json();
  };
  return { app, call, create };
}
const auth = room => ({ Authorization: `Bearer ${room.token}` });
const base = room => `/api/rooms/${room.id}`;

test('two devices exchange encrypted files, list names privately, download, delete and close the room', async t => {
  const { call, create } = await fixture(t);
  const room = await create();
  const key = await importKey(randomSecret());
  const id = randomBytes(16).toString('hex');
  const original = new File(['A private PDF document'], 'project-notes.pdf', { type: 'application/pdf' });
  const body = await encryptFile(original, key, room.id, id);
  const descriptor = await encryptDescriptor(original, key, room.id, id);
  assert.equal((await call(`${base(room)}/files/${id}`, { method: 'PUT', headers: { ...auth(room), 'Content-Type': 'application/octet-stream', 'X-File-Metadata': descriptor }, body })).status, 201);
  const listing = await (await call(base(room), { headers: auth(room) })).json();
  assert.equal(listing.files.length, 1);
  assert.equal(JSON.stringify(listing).includes('project-notes'), false);
  assert.equal((await decryptDescriptor(listing.files[0].descriptor, key, room.id, id)).name, 'project-notes.pdf');
  const res = await call(`${base(room)}/files/${id}`, { headers: auth(room) });
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  const downloaded = await decryptFile(await res.arrayBuffer(), key, room.id, id);
  assert.equal(downloaded.name, original.name);
  assert.equal(await downloaded.blob.text(), await original.text());
  assert.equal((await call(`${base(room)}/files/${id}`, { method: 'DELETE', headers: auth(room) })).status, 200);
  assert.equal((await call(`${base(room)}/files/${id}`, { headers: auth(room) })).status, 404);
  assert.equal((await call(base(room), { method: 'DELETE', headers: auth(room) })).status, 200);
  assert.equal((await call(base(room), { headers: auth(room) })).status, 404);
});

test('room credentials isolate lists, downloads, writes, deletes and room closure', async t => {
  const { call, create } = await fixture(t);
  const room = await create(), other = await create();
  const filePath = `${base(room)}/files/${'a'.repeat(32)}`;
  for (const headers of [{}, auth(other), { Authorization: 'Bearer invalid' }]) {
    for (const [path, method] of [[base(room), 'GET'], [base(room), 'DELETE'], [filePath, 'GET'], [filePath, 'PUT'], [filePath, 'DELETE']]) {
      assert.equal((await call(path, { method, headers })).status, 404);
    }
  }
});

test('expiry revokes access and frees room capacity', async t => {
  let clock = Date.now();
  const { app, call, create } = await fixture(t, { now: () => clock, maxRooms: 1 });
  const room = await create(15);
  clock += 15 * 60000 + 1;
  assert.equal((await call(base(room), { headers: auth(room) })).status, 404);
  await app.sweep();
  assert.notEqual((await create()).id, room.id);
});

test('strict host and API origin checks coexist with opening shared links', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('/', { headers: { Host: 'untrusted.example' } })).status, 421);
  assert.equal((await call('/api/rooms', { method: 'POST', headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await call('/api/rooms', { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const navigation = await call('/', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } });
  assert.equal(navigation.status, 200);
  assert.match(navigation.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(navigation.headers.get('cache-control'), 'no-store');
  assert.equal(navigation.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(navigation.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await call('/server.mjs')).status, 404);
});

test('invalid metadata, size limits, duplicate IDs and storage quotas are enforced', async t => {
  const { call, create } = await fixture(t, { maxRoomBytes: 100, maxGlobalBytes: 150 });
  const room = await create();
  const headers = { ...auth(room), 'Content-Type': 'application/octet-stream', 'X-File-Metadata': 'a'.repeat(64) };
  const path = `${base(room)}/files/${'a'.repeat(32)}`;
  assert.equal((await call(path, { method: 'PUT', headers: { ...headers, 'X-File-Metadata': '' }, body: Buffer.alloc(32) })).status, 400);
  assert.equal((await call(path, { method: 'PUT', headers, body: Buffer.alloc(20) })).status, 413);
  assert.equal((await call(path, { method: 'PUT', headers, body: Buffer.alloc(64) })).status, 201);
  assert.equal((await call(path, { method: 'PUT', headers, body: Buffer.alloc(64) })).status, 409);
  assert.equal((await call(`${base(room)}/files/${'b'.repeat(32)}`, { method: 'PUT', headers, body: Buffer.alloc(64) })).status, 413);
  assert.equal((await call(path, { method: 'DELETE', headers: auth(room) })).status, 200);
  assert.equal((await call(path, { method: 'PUT', headers, body: Buffer.alloc(64) })).status, 201);
  assert.ok(MAX_ENVELOPE_BYTES > MAX_FILE_BYTES);
});

test('room creation is rate limited and supported expiry values are checked', async t => {
  const { call } = await fixture(t);
  const create = body => call('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  assert.equal((await create('{"ttlMinutes":999}')).status, 400);
  for (let i = 0; i < 9; i++) assert.equal((await create('{}')).status, 201);
  const blocked = await create('{}');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
});

test('browser envelope round trips empty, binary, Unicode and active-content filenames', async () => {
  const key = await importKey(randomSecret());
  for (const file of [new File([], 'empty.txt'), new File([new Uint8Array([0, 255, 13, 10, 128])], 'résumé-日本語.bin'), new File(['<script>alert(1)</script>'], '../untrusted.html', { type: 'text/html' })]) {
    const blob = await encryptFile(file, key, 'room', 'file');
    const output = await decryptFile(await blob.arrayBuffer(), key, 'room', 'file');
    assert.deepEqual(new Uint8Array(await output.blob.arrayBuffer()), new Uint8Array(await file.arrayBuffer()));
    assert.equal(output.blob.type, 'application/octet-stream');
    assert.equal(output.name.includes('/'), false);
    const metadata = await encryptDescriptor(file, key, 'room', 'file');
    assert.equal((await decryptDescriptor(metadata, key, 'room', 'file')).size, file.size);
  }
});

test('deployment requires HTTPS except on loopback', async () => {
  await assert.rejects(createApp({ origin: 'http://192.168.1.2:3000' }), /HTTPS/);
  await assert.rejects(createApp({ origin: 'https://example.com/path' }), /HTTPS/);
});

test('Render runtime uses the assigned port and HTTPS URL while local defaults stay private', () => {
  assert.deepEqual(runtimeConfig({}), { port: 3000, host: '127.0.0.1', origin: 'http://localhost:3000' });
  assert.deepEqual(runtimeConfig({ RENDER: 'true', PORT: '10000', RENDER_EXTERNAL_URL: 'https://relay.onrender.com' }), { port: 10000, host: '0.0.0.0', origin: 'https://relay.onrender.com' });
  assert.equal(runtimeConfig({ RENDER_EXTERNAL_URL: 'https://relay.onrender.com', PUBLIC_ORIGIN: 'https://files.example.com' }).origin, 'https://files.example.com');
  assert.throws(() => runtimeConfig({ PORT: 'invalid' }), /PORT/);
});

test('platform health probes work with internal hosts without opening the app to them', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('/healthz', { headers: { Host: 'internal-probe' } })).status, 200);
  assert.equal((await call('/', { headers: { Host: 'internal-probe' } })).status, 421);
});

test('a multi-megabyte binary video survives streamed disk upload and download', async t => {
  const { call, create } = await fixture(t);
  const room = await create();
  const key = await importKey(randomSecret());
  const id = randomBytes(16).toString('hex');
  const contents = randomBytes(2 * 1024 * 1024 + 17);
  const file = new File([contents], 'video-transfer.mp4', { type: 'video/mp4' });
  const body = await encryptFile(file, key, room.id, id);
  const descriptor = await encryptDescriptor(file, key, room.id, id);
  const path = `${base(room)}/files/${id}`;
  assert.equal((await call(path, { method: 'PUT', headers: { ...auth(room), 'Content-Type': 'application/octet-stream', 'X-File-Metadata': descriptor }, body })).status, 201);
  const result = await decryptFile(await (await call(path, { headers: auth(room) })).arrayBuffer(), key, room.id, id);
  assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), contents);
});
