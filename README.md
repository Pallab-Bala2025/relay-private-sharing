# Relay

A responsive, account-free file-sharing web app for moving PDFs, images, videos, documents, and other files between a phone and a computer. Both devices open the same private transfer link and can upload or download. Files and filenames are encrypted in the browser with native Web Crypto AES-256-GCM before upload.

## Run on your computer

Install Node.js 22 or later, then run from this folder:

```powershell
node server.mjs
```

Open **http://localhost:3000**. No package installation, build step, or account is required.

```powershell
node --test
```

If your environment disallows spawning child processes, use `node --test --test-isolation=none` on Node 24. An optional real-browser smoke test is available at `scripts/browser-check.cjs`; it requires Playwright and its Chromium browser separately, and a running Relay server. It checks transfers in both directions using separate desktop and mobile-sized browser contexts. This is browser emulation, not testing on physical phones. Docker/HTTPS deployment still needs to be validated on your chosen host.

The default server listens only on `127.0.0.1`. Localhost is a development preview: a localhost link on your phone refers to your phone, not your computer. For actual phone-to-PC transfers, use the HTTPS deployment below. Opening an ordinary HTTP LAN address is deliberately unsupported because browser encryption requires a secure context.

## Share files

1. Choose the room lifetime: 15 minutes, 1 hour (default), or 24 hours.
2. Drop files or choose **Create a private link**. Choosing files automatically creates a room.
3. Use **Copy private link** or **Share**, then open the complete link on your other device. You can also paste it into **Join a transfer** on the same Relay website.
4. Add files from either device. The list refreshes every five seconds while the tab is visible. Use the download button to decrypt and save a file.
5. Remove individual files or choose **End transfer** to delete the room for both devices.

The room accepts up to **20 files**, **100 MiB per file**, and approximately **500 MiB of encrypted data**. The UI uses the familiar label “MB” for these binary limits. Upload and download encryption uses whole-file buffers; large files can require several times their size in browser memory. Use smaller files on low-memory phones. There is no upload resume; keep the tab open until the upload finishes.

## Deploy for your phone and computer

### Render

The included `render.yaml` defines one free Node web service in Singapore. Connect this repository in Render and create a Blueprint, or create a Node web service using build command `node --test`, start command `node server.mjs`, and health check `/healthz`. Set `NODE_VERSION=24` and `HOST=0.0.0.0`. The application automatically uses Render's `PORT` and `RENDER_EXTERNAL_URL`, including its managed HTTPS URL. No application secrets need to be added to Render. For a custom domain, set `PUBLIC_ORIGIN` to its exact HTTPS origin.

The free plan is for preview/personal testing. Render sleeps free web services after 15 minutes without inbound traffic and can restart them for platform maintenance. Relay's rooms and temporary files are lost on sleep, restart, or deployment, even if their chosen lifetime has not elapsed. Keep both transfer tabs open while sharing and save any files you want to keep. See [Render's free-plan limits](https://render.com/docs/free). Keep this single-instance: rooms are stored in memory and cannot be shared between replicas.

### Docker on your own server

Use a server with a domain you control, DNS pointing at that server, Docker Compose, and inbound ports 80 and 443. Both devices must be able to reach the domain. Caddy obtains and renews the HTTPS certificate.

1. Copy `.env.example` to `.env` and replace the sample domain and certificate contact email.
2. Run `docker compose up -d --build`.
3. Open `https://YOUR_DOMAIN` on both devices.

The Node service is only exposed inside the Docker network. Caddy is the public entry point. Temporary encrypted files are placed in a size-limited container tmpfs; the application runs as a non-root user with a read-only root filesystem and dropped Linux capabilities. Rooms are ephemeral and disappear on a server restart. The container has a memory limit; tmpfs data counts toward it, so provision the host accordingly. Public anonymous room creation still needs hosting-level bandwidth, connection, and abuse controls appropriate to your traffic.

For a separately managed reverse proxy, configure `PUBLIC_ORIGIN=https://your-domain.example`, `PORT=3000`, and a suitable `HOST`. Keep port 3000 private. The proxy must preserve the public `Host` header. Never log `Authorization` headers. The server does not trust forwarded IP headers: clients behind one proxy share the in-process rate-limit budget. Adjust infrastructure limits before using this as a multi-user public service.

## Security boundaries

- **No account does not mean no access control.** Room IDs are random; a separate 256-bit bearer token authorizes each room request. Only the token hash is retained in server memory. Anyone with the full link can read, upload, delete, or end that room. There are no read-only links or owner roles.
- **Browser encryption:** a random 256-bit room key encrypts file contents and filename metadata using the platform's AES-GCM. Independent random 96-bit IVs and context-bound additional authenticated data are used for each encryption. The key is in the URL fragment, which browsers do not send to the server; requests send only the bearer token. The app immediately removes the fragment from the address bar and keeps the room credentials in tab-scoped session storage for reloads. Links may still be exposed by clipboard tools, browser synchronization, extensions, recipients, or the channel used to share them. Closing the tab is not a reliable revocation mechanism; use **End transfer**.
- **Untrusted uploads remain inert.** Only ciphertext is stored outside the public web directory, using server-generated storage paths. Files are not previewed or executed. Downloads use `application/octet-stream`, an attachment disposition, sanitized filenames, and `nosniff`. Encrypted files cannot be scanned by the server for malware. Encryption does not make a malicious file safe to open.
- **Expiry and deletion:** expired rooms immediately reject requests; a 15-second sweep removes their stored files. Completed uploads are removed when a room is ended. Normal shutdown removes the temporary directory. An abrupt crash during a non-container run may leave inaccessible ciphertext in the OS temporary directory; the app does not promise forensic secure erasure. Container tmpfs is recommended. Downloaded copies cannot be revoked.
- **HTTP hardening:** restrictive Content Security Policy; no inline app scripts, third-party scripts, analytics, CDNs, or external fonts; no framing; no referrers; no caching; strict origin and host checks; API rate limiting; streamed upload byte limits; room, file-count, disk, timeout, and connection limits. Storage defaults to a global 2 GiB quota across at most 50 rooms.
- **Limits of protection:** the server observes room IDs, encrypted byte sizes, transfer timing and connection addresses. The server serves the JavaScript and must be trusted: a compromised server or browser could alter it to expose keys. Compromised devices, unsafe downloads, leaked links, denial of service, and hosting misconfiguration are not prevented by browser encryption. This is a functional starting point, not an independently audited or “unhackable” product. No device hacking functionality is included.

The design follows the browser's [native Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/encrypt) and relevant [OWASP file-upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html). Because this is an opaque encrypted relay supporting arbitrary file formats, it cannot inspect file signatures or malware; attachment-only downloads and trusting the sender remain essential.

## Project layout

```text
server.mjs          HTTP server, room authorization, temporary storage and expiry
public/index.html   Responsive transfer interface and help dialogs
public/styles.css   Desktop and mobile styling
public/app.js       Room management, upload/download, progress and device syncing
public/crypto.js    Native browser encryption and encrypted metadata envelopes
test/relay.test.mjs  Functional and access-control integration tests
Dockerfile          Minimal non-root Node container
compose.yaml        HTTPS reverse proxy and isolated temporary storage
Caddyfile           HTTPS proxy configuration
```

No third-party runtime dependencies. API room state is in memory; this deployment is single-instance and intentionally has no permanent file history or recovery after expiry.
