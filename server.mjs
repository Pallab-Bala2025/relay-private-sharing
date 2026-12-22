import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readFile, rm, open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { MAX_ENVELOPE_BYTES, MAX_FILE_BYTES, safeName } from './public/crypto.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const idPattern = /^[a-f0-9]{32}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const digest = value => createHash('sha256').update(value).digest();
const fail = (status, message) => Object.assign(new Error(message), { status });
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/crypto.js', ['crypto.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

export function runtimeConfig(env = process.env) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
  return {
    port,
    host: env.HOST || (env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1'),
    origin: env.PUBLIC_ORIGIN || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`,
  };
}

export async function createApp(options = {}) {
  const origin = options.origin || process.env.PUBLIC_ORIGIN || 'http://localhost:3000';
  const base = new URL(origin);
  if (base.origin !== origin || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin, or HTTP localhost for development.');
  const storage = await mkdtemp(join(tmpdir(), 'relay-'));
  const rooms = new Map();
  // The public board is separate from legacy private rooms. Private files and
  // keys are never copied into this board or exposed through its endpoints.
  const shared = { id: randomBytes(16).toString('hex'), public: true, expiresAt: Infinity, files: new Map(), reserved: 0, deleted: false };
  const publicFileLifetime = 24 * 60 * 60 * 1000;
  const limits = new Map();
  const now = options.now || Date.now;
  const maxRooms = options.maxRooms ?? 50;
  const maxGlobalBytes = options.maxGlobalBytes ?? 2 * 1024 ** 3;
  const maxRoomBytes = options.maxRoomBytes ?? 500 * 1024 ** 2;
  let globalReserved = 0;
  let closed = false;
  const assets = new Map(await Promise.all([...staticFiles].map(async ([url, [file, type]]) => [url, { body: await readFile(join(ROOT, 'public', file)), type }])));

  function headers(res) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    if (base.protocol === 'https:') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
  function rateLimit(req, bucket, maximum) {
    const key = `${req.socket.remoteAddress}:${bucket}`;
    let item = limits.get(key);
    if (!item || item.reset <= now()) {
      if (limits.size >= 10000) throw fail(503, 'Server is busy. Try again shortly.');
      item = { count: 0, reset: now() + 60000 }; limits.set(key, item);
    }
    if (++item.count > maximum) throw fail(429, 'Too many requests. Try again in one minute.');
  }
  function release(room, file) {
    if (file.released) return;
    file.released = true;
    room.reserved -= file.reserved;
    globalReserved -= file.reserved;
  }
  async function destroyRoom(room) {
    room.deleted = true;
    rooms.delete(room.id);
    await Promise.all([...room.files.values()].map(async file => {
      release(room, file);
      if (!file.pending) await rm(file.path, { force: true });
    }));
  }
  async function sweep() {
    for (const room of rooms.values()) if (room.expiresAt <= now()) await destroyRoom(room);
    for (const [id, file] of shared.files) {
      if (!file.pending && file.expiresAt <= now()) {
        shared.files.delete(id); release(shared, file); await rm(file.path, { force: true });
      }
    }
    for (const [key, item] of limits) if (item.reset <= now()) limits.delete(key);
  }
  function authorize(req, roomId) {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const room = rooms.get(roomId);
    if (!room || room.expiresAt <= now() || !tokenPattern.test(token) || !timingSafeEqual(room.tokenHash, digest(token))) throw fail(404, 'This room is unavailable, expired, or the link is incorrect.');
    return room;
  }
  async function smallJson(req) {
    if (req.headers['content-type'] !== 'application/json') throw fail(415, 'Expected JSON.');
    const chunks = []; let length = 0;
    for await (const chunk of req) { length += chunk.length; if (length > 1024) throw fail(413, 'Request is too large.'); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail(400, 'Invalid JSON.'); }
  }

  const server = http.createServer({ requestTimeout: 120000, headersTimeout: 15000, maxHeaderSize: 8192 }, async (req, res) => {
    headers(res);
    try {
      // Platform health probes can use an internal Host header. This endpoint
      // contains no room data and does not alter state.
      if (req.method === 'GET' && req.url === '/healthz') { json(res, 200, { status: 'ok' }); return; }
      if (req.headers.host !== base.host) throw fail(421, 'Unrecognized host.');
      if (req.headers.origin && req.headers.origin !== origin) throw fail(403, 'Cross-origin requests are not allowed.');
      const path = new URL(req.url, origin).pathname;
      if (['GET', 'HEAD'].includes(req.method) && assets.has(path)) {
        const asset = assets.get(path); res.writeHead(200, { 'Content-Type': asset.type }); res.end(req.method === 'HEAD' ? undefined : asset.body); return;
      }
      if (!path.startsWith('/api/')) throw fail(404, 'Not found.');
      if (req.headers['sec-fetch-site'] === 'cross-site') throw fail(403, 'Cross-site requests are not allowed.');
      rateLimit(req, 'api', 360);
      if (path === '/api/shared' && req.method === 'GET') {
        json(res, 200, {
          mode: 'public',
          files: [...shared.files.values()].filter(f => !f.pending && f.expiresAt > now()).map(f => ({ id: f.id, name: f.name, size: f.bytes, type: f.type, createdAt: f.createdAt, expiresAt: f.expiresAt })),
          maxFileBytes: MAX_FILE_BYTES, maxFiles: 20, fileLifetimeHours: 24,
        }); return;
      }
      if (path === '/api/shared') throw fail(405, 'The public space cannot be closed. You can remove your own uploads.');
      if (req.method === 'POST' && path === '/api/rooms') {
        rateLimit(req, 'create', 10);
        const body = await smallJson(req);
        const ttl = body?.ttlMinutes ?? 60;
        if (![15, 60, 1440].includes(ttl)) throw fail(400, 'Choose a supported expiry.');
        await sweep();
        if (rooms.size >= maxRooms) throw fail(503, 'All transfer rooms are in use. Try again later.');
        const id = randomBytes(16).toString('hex');
        const token = randomBytes(32).toString('base64url');
        const room = { id, tokenHash: digest(token), expiresAt: now() + ttl * 60000, files: new Map(), reserved: 0, deleted: false };
        rooms.set(id, room);
        json(res, 201, { id, token, expiresAt: room.expiresAt }); return;
      }
      const parts = path.split('/').filter(Boolean);
      const publicFile = parts.length === 4 && parts[1] === 'shared' && parts[2] === 'files' && idPattern.test(parts[3]);
      if (!publicFile && (parts[1] !== 'rooms' || !idPattern.test(parts[2] || '') || parts.length < 3)) throw fail(404, 'Not found.');
      const room = publicFile ? shared : authorize(req, parts[2]);
      if (parts.length === 3 && req.method === 'GET') {
        json(res, 200, { id: room.id, expiresAt: room.expiresAt, files: [...room.files.values()].filter(f => !f.pending).map(f => ({ id: f.id, bytes: f.bytes, descriptor: f.descriptor, createdAt: f.createdAt })) }); return;
      }
      if (parts.length === 3 && req.method === 'DELETE') { await destroyRoom(room); json(res, 200, { deleted: true }); return; }
      if (!publicFile && (parts.length !== 5 || parts[3] !== 'files' || !idPattern.test(parts[4]))) throw fail(404, 'Not found.');
      const fileId = publicFile ? parts[3] : parts[4];
      if (req.method === 'PUT') {
        rateLimit(req, 'upload', 40);
        if (req.headers['content-type'] !== 'application/octet-stream') throw fail(415, 'Expected a binary file upload.');
        const descriptor = req.headers['x-file-metadata'];
        if (typeof descriptor !== 'string' || !(publicFile ? /^[A-Za-z0-9_-]{4,4096}$/ : /^[A-Za-z0-9_-]{40,4096}$/).test(descriptor)) throw fail(400, 'Valid file metadata is required.');
        let metadata;
        if (publicFile) {
          try { metadata = JSON.parse(Buffer.from(descriptor, 'base64url').toString('utf8')); } catch { throw fail(400, 'Invalid file metadata.'); }
          if (!metadata || typeof metadata.name !== 'string' || !metadata.name.length || metadata.name.length > 180 || !Number.isSafeInteger(metadata.size) || metadata.size < 0 || metadata.size > MAX_FILE_BYTES || typeof metadata.type !== 'string' || metadata.type.length > 120 || /[\r\n]/.test(metadata.type)) throw fail(400, 'Invalid file metadata.');
        }
        if (room.files.has(fileId)) throw fail(409, 'This file already exists.');
        if (room.files.size >= 20) throw fail(413, 'This space can hold up to 20 files.');
        const declared = req.headers['content-length'];
        const maximum = publicFile ? MAX_FILE_BYTES : MAX_ENVELOPE_BYTES;
        if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) < (publicFile ? 0 : 32) || Number(declared) > maximum)) throw fail(413, 'File exceeds the size limit.');
        if (publicFile && declared !== undefined && Number(declared) !== metadata.size) throw fail(400, 'File size does not match its metadata.');
        const reserved = publicFile ? metadata.size : declared === undefined ? maximum : Number(declared);
        if (room.reserved + reserved > maxRoomBytes || globalReserved + reserved > maxGlobalBytes) throw fail(413, 'Transfer storage is full. Remove a file and try again.');
        const deleteToken = publicFile ? randomBytes(32).toString('base64url') : undefined;
        const file = { id: fileId, descriptor, path: join(storage, `${room.id}-${fileId}.blob`), pending: true, reserved, bytes: 0, createdAt: now(), released: false,
          ...(publicFile ? { name: safeName(metadata.name), type: metadata.type, deleteTokenHash: digest(deleteToken) } : {}),
        };
        room.files.set(fileId, file); room.reserved += reserved; globalReserved += reserved;
        let handle;
        try {
          handle = await open(file.path, 'wx', 0o600);
          for await (const chunk of req) {
            if (room.deleted || room.expiresAt <= now()) throw fail(410, 'This room has expired or was closed.');
            file.bytes += chunk.length;
            if (file.bytes > reserved) throw fail(413, 'File exceeds the size limit.');
            await handle.writeFile(chunk);
          }
          await handle.close(); handle = undefined;
          if ((publicFile ? file.bytes !== metadata.size : file.bytes < 32) || room.deleted || room.expiresAt <= now()) throw fail(400, 'Upload was incomplete or the room expired.');
          room.reserved -= reserved - file.bytes; globalReserved -= reserved - file.bytes; file.reserved = file.bytes;
          file.pending = false;
          if (publicFile) {
            file.createdAt = now(); file.expiresAt = now() + publicFileLifetime;
            json(res, 201, { id: file.id, name: file.name, type: file.type, size: file.bytes, createdAt: file.createdAt, expiresAt: file.expiresAt, deleteToken });
          } else json(res, 201, { id: file.id, bytes: file.bytes, createdAt: file.createdAt });
        } catch (error) {
          if (handle) await handle.close();
          release(room, file); room.files.delete(fileId); await rm(file.path, { force: true }); throw error;
        }
        return;
      }
      const file = room.files.get(fileId);
      if (!file || file.pending || (publicFile && file.expiresAt <= now())) throw fail(404, 'File is unavailable or has expired.');
      if (req.method === 'GET') {
        const info = await stat(file.path);
        const disposition = publicFile ? `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}` : 'attachment; filename="encrypted.relay"';
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Content-Disposition': disposition });
        await pipeline(createReadStream(file.path), res); return;
      }
      if (req.method === 'DELETE') {
        if (publicFile) {
          rateLimit(req, 'delete', 40);
          const token = req.headers['x-delete-token'];
          if (typeof token !== 'string' || !tokenPattern.test(token) || !timingSafeEqual(file.deleteTokenHash, digest(token))) throw fail(403, 'Only the browser that uploaded this file can remove it.');
        }
        room.files.delete(fileId); release(room, file); await rm(file.path, { force: true }); json(res, 200, { deleted: true }); return;
      }
      throw fail(405, 'Method not allowed.');
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const status = error.status || 500;
      if (status === 429) res.setHeader('Retry-After', '60');
      if (status === 500) console.error('Request failed:', error.code || error.name);
      json(res, status, { error: status === 500 ? 'Something went wrong. Please try again.' : error.message });
    }
  });
  server.maxRequestsPerSocket = 500;
  server.maxConnections = 200;
  server.keepAliveTimeout = 5000;
  const timer = setInterval(() => { sweep().catch(() => console.error('Room cleanup failed.')); }, 15000);
  timer.unref();
  return { server, sweep, async close() {
    if (closed) return; closed = true; clearInterval(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(storage, { recursive: true, force: true });
  } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { port, host, origin } = runtimeConfig();
  const app = await createApp({ origin });
  app.server.listen(port, host, () => console.log(`Relay is ready at ${origin}\nTemporary rooms are erased when the server stops.`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
