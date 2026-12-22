# Relay — public shared files

**Live website:** https://relay-private-sharing.onrender.com

Open the same website on your phone and computer. Upload a PDF, photo, video, or other file on either device and it appears automatically in the shared list on the other. No private transfer links, pairing codes, or sign-in are required.

**Every visitor can see and download every public upload.** This mode was selected explicitly by the owner. Do not upload confidential files. Public uploads are transmitted over HTTPS and stored temporarily as ordinary file contents; they are not end-to-end encrypted.

## How to use it

1. Open the website on both devices.
2. Choose or drop files on either device.
3. The other device updates automatically within about three seconds while its page is visible. A background tab refreshes when you return to it.
4. Press the download button to save a file.

The browser that uploaded a file can remove it using the trash button. A random deletion receipt is saved in that browser's local storage; the server stores only its hash. Other visitors cannot delete that file without its receipt. Clearing browser storage loses the ability to remove the upload early. Files already downloaded cannot be recalled.

## Limits and retention

- 100 MiB per file (shown as “100 MB” in the interface).
- 20 files and 500 MiB total in the public shared space.
- Each file expires 24 hours after its upload finishes. Expired files immediately disappear from listings and cannot be downloaded; a 15-second cleanup sweep removes them from temporary storage.
- A server restart, redeployment, or hosting sleep removes all shared files sooner. This is temporary transfer storage, not a backup service.
- Uploads time out after two minutes and cannot be resumed. Keep the page open until an upload finishes.
- Public uploads are not scanned for malware. Downloads are attachments; the app does not preview or execute uploaded content. Only open files you trust.

## Local development

Node.js 22 or later is required. There are no third-party runtime dependencies or build steps.

```powershell
node server.mjs
```

Open http://localhost:3000. The default server binds only to `127.0.0.1`. Localhost is a preview on one computer; use the HTTPS deployment for actual phone-to-PC transfers.

```powershell
node --test
```

On Node 24 in environments that disallow child processes, use `node --test --test-isolation=none`. The 16 tests cover public sharing, private-room isolation, deletion ownership, metadata and size validation, expiry, quotas, host/origin validation, and Render configuration.

`scripts/browser-check.cjs` is an optional Playwright smoke test for a running local server. It requires Playwright and Chromium separately and uses independent desktop and mobile-sized browser contexts. It verifies automatic updates in both directions without pressing Refresh or exchanging links, exact downloaded contents, uploader-only deletion, persistence of deletion receipts, and the mobile layout. Physical phones are not emulated beyond their viewport and input configuration.

## Render deployment

`render.yaml` configures a free Node web service in Singapore:

| Setting | Value |
| --- | --- |
| Build | `node --test` |
| Start | `node server.mjs` |
| Health check | `/healthz` |
| Node | `24` |
| Host | `0.0.0.0` |

The app automatically reads Render's `PORT` and `RENDER_EXTERNAL_URL`. Render terminates HTTPS. For a custom domain, set `PUBLIC_ORIGIN` to that exact HTTPS origin. Keep the app single-instance because its shared index and deletion hashes live in memory.

The free service sleeps after 15 minutes without inbound traffic and may restart for maintenance. Its filesystem is ephemeral. See [Render's free-plan limits](https://render.com/docs/free). Public traffic can use hosting bandwidth and fill the shared storage; provider-level abuse controls and moderation are needed before offering this broadly as a production service.

## Docker deployment

Copy `.env.example` to `.env`, set a domain you control and a certificate contact email, point its DNS at your server, and run:

```powershell
docker compose up -d --build
```

Open ports 80 and 443. Caddy manages HTTPS; Node is exposed only inside the Docker network. The Node container runs as a non-root user, with a read-only root filesystem, dropped capabilities, and size-limited temporary storage. For another reverse proxy, preserve the public Host header and keep the Node port private. Docker deployment must be validated on your chosen host.

## Security boundaries

- Public files and filenames are intentionally accessible to everyone, including the server operator. The UI displays this before uploading. There is no claim of private or end-to-end encrypted sharing for this board.
- Download responses use `application/octet-stream`, attachment disposition, sanitized filenames, and `nosniff`. Storage paths use generated identifiers outside the public asset directory. Filenames are rendered with `textContent` in the browser.
- A 256-bit per-file deletion receipt is returned only in the successful upload response. Its hash stays on the server. Public listings and downloads do not expose receipts or hashes. There is no public endpoint to wipe the entire board.
- The server enforces byte counts, metadata validation, duplicate-ID protection, upload quotas, rate limits, timeouts, connection limits, strict Host/Origin checks, no caching, a restrictive Content Security Policy, no framing, and no referrers. No analytics, external fonts, or third-party client scripts are loaded.
- The original private-room API remains isolated for compatibility. Its authorization and encryption are unchanged; private files and keys are never exposed through `/api/shared`. The public interface does not import old private links or copy private files into the shared board.
- The app does not trust forwarded IP headers. Clients behind the same proxy share its rate-limit budget, which is suitable for a small personal demo and needs adjustment at the infrastructure level for a larger public service.
- Normal shutdown removes temporary storage. An abrupt non-container crash can leave files in the operating system's temporary directory. Deletion is not forensic secure erasure.
- This app has not had an independent security audit. It does not protect against malicious downloads, compromised devices, all denial-of-service attacks, or hosting misconfiguration.

## Public API

- `GET /api/shared`: list the same public files for every visitor; no credentials required.
- `PUT /api/shared/files/:id`: upload binary file contents using a random 32-character hexadecimal ID and a base64url JSON `X-File-Metadata` header containing `name`, `size`, and `type`. The response includes the private deletion receipt.
- `GET /api/shared/files/:id`: download a public file as an attachment.
- `DELETE /api/shared/files/:id`: remove a file only with its `X-Delete-Token` receipt.

The frontend polls every three seconds, refreshes when brought to the foreground, and automatically reconnects after a restart. It stores only deletion receipts locally; no account or private transfer link is needed.
