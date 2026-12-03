# File Server

A browser dashboard for private file storage. Create an account, upload files, see upload progress, and download or delete your own files. Express serves the dashboard and API together. MongoDB stores accounts, sessions, and file metadata. The storage directory holds the file bytes.

## Run locally

Install Node.js 24. Check the MongoDB Windows service in PowerShell.

```powershell
Get-Service -Name MongoDB
```

- **Service missing** — Install MongoDB Community Server with the Windows MSI. In the installer, enable **Install MongoD as a Service** and keep the service name `MongoDB`. Run the check again after installation. [Official Windows installation guide](https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-windows/)
- **Stopped** — Open PowerShell as Administrator and run `Start-Service -Name MongoDB`, then check the status again.
- **Running** — Run the following commands from the directory containing this README.

```powershell
Set-Location server
npm.cmd ci
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env
}
npm.cmd start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000), choose **Create an account**, and set a password of at least 12 characters. Upload a small text file, download it from **Stored files**, and use **Delete** to remove it.

The example environment points to MongoDB at `127.0.0.1:27017`. Set `MONGODB_URI` to your own database connection if needed. Existing `.env` settings take precedence over application defaults, and shell environment variables take precedence over the file. Use `npm.cmd run dev` for automatic server restart during development. On macOS or Linux, replace `npm.cmd` with `npm`.

## Configuration

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | Accepts `development`, `test`, or `production`. Defaults to development. Production enables Secure session cookies. |
| `MONGODB_URI` | Required MongoDB connection string. |
| `HOST` and `PORT` | Defaults to `127.0.0.1:3000` in development and listens on `0.0.0.0` by default in production. |
| `STORAGE_PATH` and `TEMP_PATH` | Separate private, writable directories. Production requires explicit absolute paths. Relative paths resolve from `server/` in development and tests. |
| `MAX_FILE_SIZE` | Positive integer in bytes. The default is 100 MiB per file. |
| `MAX_STAGED_UPLOAD_BYTES` | Total simultaneous staged payload budget in bytes. Defaults to 512 MiB or one maximum-sized file plus one byte, whichever is larger. |
| `MAX_ACCOUNT_STORAGE_BYTES` | Per-account storage quota in bytes. The production default is 500 MiB. Set it to `0` for unlimited storage in local development or tests. |
| `ALLOW_REGISTRATION` | Defaults to `true`. Use `false` for a public sample-only deployment. Existing accounts can still sign in. |
| `TRUST_PROXY_HOPS` | Defaults to `0`. Set it to the number of trusted proxy hops for your deployment. |

The dashboard sends one file per request. It queues multiple selected files one at a time. Uploads accept common documents, images, archives, audio, and video. The server uses the supplied MIME type and filename to apply the upload policy and serves uploaded content as attachments. Downloads and deletions are scoped to the signed-in owner. Pending uploads reserve space until they complete or are cleaned up. A successful deletion releases its space.

Each staging slot reserves `MAX_FILE_SIZE + 1` bytes. The server admits at most 32 simultaneous staged uploads and returns 503 with a retry interval when slots are full. Failed staging cleanup holds its slot until recovery removes the file. Keep filesystem headroom for staging, stored files, and filesystem overhead, especially when both directories use the same disk.

`GET /health` checks that the HTTP process is live. `GET /ready` returns 200 when MongoDB responds to a ping and 503 when it is unavailable. `GET /api` lists the implemented routes. API requests that change state require `X-Requested-With: FileServer`, which the dashboard sends automatically.

## Try the sample handoff

1. Open [the local demo](http://127.0.0.1:3000/demo) directly. Select **Start sample handoff** to create your own sample.
2. Download the three sample files. The browser verifies each file against its SHA-256 checksum. If a download is interrupted, use **Retry download** on that file and continue when the checklist shows **3 of 3 verified**.
3. Enter a sample name and select **Confirm receipt**. Open **Sender view** to see the same name, confirmation time, and revision. Browsers using the same sample link share its verification progress.

Each demo starts with independent progress. Sample handoffs last 30 minutes and MongoDB cleans up expired demo records. The server allows up to 15 starts per minute per client IP and holds up to 250 demo records. The three starter files and corrected notes ship with the app, so starting a demo uses no upload disk space.

To try a correction, verify **Inspection summary.txt** and **Photo checklist.txt**, then choose **Request replacement** on **Reviewer notes.txt** and enter a reason. Switch to **Sender view** and apply the corrected sample. Return to **Recipient view** to verify only **Corrected reviewer notes.txt**. Confirm receipt and check that both views show **Revision 2**.

## Verify a file handoff

Sign in, upload or select files in **Stored files**, then choose an expiration and select **Create handoff link**. Copy the link before leaving the page. Anyone who has that link can access its selected files until the link expires or you revoke it.

Use a localhost or 127.0.0.1 link for testing on the computer running the server. For a recipient on another device, open the dashboard at a reachable HTTPS address before creating the link. The recipient's browser needs that secure connection to verify downloaded files.

A new handoff can contain up to 200 MiB of files, subject to the per-file upload limit. The server builds up to two new handoffs at a time. If it is busy, retry after the interval shown in the response. The sender dashboard shows the newest 20 handoffs first. Select **Load older handoffs** to see more.

Open the link in a separate browser session. Download each file to check its bytes against the handoff’s SHA-256 manifest. Retry individual failed downloads, then enter a name and select **Confirm receipt** once all files are verified. The sender can use **Refresh handoffs** to see progress and the receipt.

Each recipient page downloads and verifies one file at a time.

Everyone using the same link shares its verification progress. A receipt records the confirmed revision, the confirmation time, and the name entered by whoever confirms. A person opening a link that already shows all files verified can confirm it without repeating the downloads. The name is self-reported.

Handoffs refer to the sender’s stored files. Deleting one can make it unavailable to recipients who still need it. The dashboard keeps the manifest and records that a shared file is unavailable.

Recipients can flag a file with a short replacement reason. Use **Refresh handoffs** in the sender dashboard to see the request. Pick a replacement from your stored files or upload one first. The recipient can refresh the same link and verify the replacement while keeping progress on the other files. Each handoff supports one open request and up to 20 revisions. Receipts remain tied to the revision and file checksums they confirmed.

## Run the tests

Run `npm.cmd test` from `server/` with a local MongoDB instance available. The integration test uses a database with a generated name and disposable filesystem paths. To select another local MongoDB port, set `TEST_MONGODB_URI` before running the command.

```powershell
$env:TEST_MONGODB_URI = 'mongodb://127.0.0.1:27017'
npm.cmd test
```

The tests cover startup configuration, readiness, sign-in and sign-out, isolated file listings, upload limits, concurrent quota checks, upload recovery, byte-for-byte downloads after restart, deletion, and demo isolation and limits.

With Chrome installed, run `npm.cmd run test:browser` against the same local MongoDB instance. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a specific Chromium executable if needed. This suite checks the dashboard, private handoffs, and the signed-out demo. The demo test interrupts one download, retries it, compares file bytes and receipts, and opens a second independent session.

## Deploy

### Render web service and MongoDB Atlas

Create one native Node web service from a Git branch containing the app. The same Express service serves the dashboard and API. Use these service settings. [Render Express deployment](https://render.com/docs/deploy-node-express-app) · [Render Node.js versions](https://render.com/docs/node-version) · [Render health checks](https://render.com/docs/health-checks)

| Setting | Value |
| --- | --- |
| Root directory | `file-server-project/server` from the outer workspace. Use `server` if the repository root contains this README. |
| Node.js | 24.x, selected by the package's `engines.node` range |
| Build command | `npm ci --omit=dev` |
| Start command | `npm start` |
| Health check path | `/ready` |
| Instances | One instance, with one Node process |
| Persistent disk mount | `/var/data` |

Render requires a paid web service for a persistent disk. Files under the mount survive a restart. Run a single instance because upload quota coordination and demo admission are process-local. [Render persistent disks](https://render.com/docs/disks)

Use a permanent storage filesystem that supports hard links. Upload publication uses a same-directory hard link to install a file without overwriting an existing destination and to track ownership during recovery. Recovery leaves destination bytes from older unfinished records in place when it cannot establish ownership. Keep `STORAGE_PATH` under the persistent mount. The app allows five seconds for active HTTP requests to drain, followed by two seconds each for storage recovery and MongoDB close. The command-line process enforces an overall ten-second shutdown deadline.

In Atlas, use a separate application database and a database user with `readWrite` on that database so the app can create collections and indexes. Add the service's outbound addresses to the Atlas IP access list. Set the database name in the connection string and save the string as a secret environment variable on the web service. [Atlas connection setup](https://www.mongodb.com/docs/atlas/connect-to-database-deployment/) · [Render outbound IP addresses](https://render.com/docs/outbound-ip-addresses)

| Environment variable | Production setting |
| --- | --- |
| `NODE_ENV` | `production` |
| `MONGODB_URI` | The application database's Atlas connection string, stored as a secret |
| `HOST` and `PORT` | Bind to `0.0.0.0` and let the service supply `PORT` |
| `STORAGE_PATH` | `/var/data/files` |
| `TEMP_PATH` | `/var/data/temp`, a separate writable directory |
| `ALLOW_REGISTRATION` | `false` on the public sample deployment |
| `TRUST_PROXY_HOPS` | `1` for a single trusted proxy forwarding to Express. Verify the actual path, client IP handling, and HTTPS behavior on the host before sharing the URL. |
| `MAX_ACCOUNT_STORAGE_BYTES` | A positive per-account quota that fits the disk budget |

### Verify the live service

To enable new sign-ups on Render, open the web service's **Environment** tab,
set `ALLOW_REGISTRATION` to `true`, and save and deploy. Open `/api` on the
deployed service and check that `registrationOpen` is `true`, then reload the
sign-in page to see **Create an account**. Set `ALLOW_REGISTRATION` to
`false` for a public demo with sign-ups closed. Existing users can still
sign in, and visitors can open `/demo` directly.

1. Check that Render marks the service healthy, `/ready` returns 200, and the dashboard opens over HTTPS. With an authorized test account, verify that sign-in uses a Secure session cookie and that private requests succeed over HTTPS.
2. Upload a synthetic file with the test account and save its SHA-256 hash. Restart the service, download the file, compare its hash, and delete the fixture. Use a controlled test account prepared before disabling registration.
3. In a fresh signed-out browser, open the deployed service’s `/demo` page. Follow the sample walkthrough and confirm that both views show the same receipt. Start a second sample from another browser session and confirm that it shows zero progress. Use the public `/demo` URL for your résumé.
