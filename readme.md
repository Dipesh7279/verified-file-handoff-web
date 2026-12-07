# Verified File Handoff

A sender shares selected files, the recipient checks that the downloaded files match, and the sender sees which revision the recipient confirmed.

## Live Demo - https://verified-file-handoff-web.onrender.com/

**Public demo URL pending** · [Open the local demo](http://127.0.0.1:3000/demo) after [starting the server](#run-locally).

Try both sides of a handoff with three sample files. No account or upload is required.

1. Choose **Start sample handoff**. Download the three files one at a time until the checklist reads **3 of 3 verified**. If a transfer is interrupted, choose **Retry download** on that file.
2. Enter a sample name and choose **Confirm receipt**.
3. Open **Sender view**. Look for the name you entered, the confirmation time, and the revision you confirmed.

**Try a correction:** Start a fresh sample. Verify `Inspection summary.txt` and `Photo checklist.txt`, then choose **Request replacement** on `Reviewer notes.txt` and submit a reason. In **Sender view**, choose **Apply sample replacement**. Switch to **Recipient view** and download `Corrected reviewer notes.txt`. The other two files keep their verified status. Confirm receipt to see **Revision 2**.

## What the project does

The signed-out sample uses bundled files and expires after 30 minutes. Each new sample starts with its own checklist. Opening the same sample link in another browser shows the progress already recorded for that handoff.

In the signed-in dashboard, each account can upload, list, download, and delete its own files. Select files under **Stored files**, choose an expiry and an access mode, then choose **Create handoff link**. Copy the link before leaving the page. The sender can revoke it before it expires.

| Access mode | Who can open the link? | What does the receipt record? |
| --- | --- | --- |
| **Anyone with the link** | Anyone who holds the active link. | The name entered by the person confirming, the revision, and the confirmation time. |
| **Specific account** | The holder must also sign in to the account selected by the sender. The recipient gets their code from **Show my recipient code** and shares it with the sender. | Confirmation by the selected signed-in account, the revision, and the confirmation time. |

SHA-256 verification means the browser calculates a fingerprint from the downloaded bytes and checks that it matches the fingerprint recorded for that file. Once all files in the revision are verified and any replacement request is resolved, the recipient can confirm receipt.

## How it works

Follow a file called `report.pdf` from the sender’s dashboard to the recipient’s receipt.

1. **Upload.** The browser sends the PDF to Express. The server checks the signed-in owner, stages the upload in a temporary directory, and saves the bytes on private disk. MongoDB holds the file record, including its owner, size, and storage key. It also holds accounts and sessions. [File routes](server/src/routes/files.js) · [Upload service](server/src/services/uploads.js) · [Database models](server/src/models/index.js)
2. **Share.** The sender selects the PDF. Express reads the stored bytes to build a manifest, the list of files, sizes, and checksums for this revision. MongoDB stores the handoff and its access rules. The link refers to the stored PDF, so deleting the original can make a pending download unavailable. [Handoff routes](server/src/routes/handoffs.js)
3. **Verify and confirm.** The recipient’s browser downloads the PDF, checks its size and checksum, and reports verification for the current revision. Confirming writes a receipt to MongoDB. The sender chooses **Refresh handoffs** to see it. A replacement creates a new revision on the same link, preserves verification for unchanged files, and keeps earlier receipts tied to the versions they confirmed. [Recipient logic](server/public/recipient.js) · [Sender dashboard](server/public/dashboard.js)

## Run locally

Install **Node.js 24** and start a local **MongoDB** instance. On Windows, run `Get-Service -Name MongoDB` if you installed MongoDB as a service. If it is stopped, run `Start-Service -Name MongoDB` in an administrator PowerShell window. [MongoDB Windows installation guide](https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-windows/)

From the Git repository root (the directory containing this README and `server/`), run:

```powershell
Set-Location server
npm.cmd ci
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env
}
npm.cmd start
```

- **Try the sample:** [Local demo](http://127.0.0.1:3000/demo).
- **Use your own files:** Open the [local dashboard](http://127.0.0.1:3000), choose **Create an account**, and upload a small document. Passwords must be 12–128 characters.

The example configuration connects to MongoDB at `127.0.0.1:27017`. Use `MONGODB_URI` to select another database. Shell environment variables take precedence over `.env`. For automatic restart during development, run `npm.cmd run dev` from `server/`. [Example configuration](server/.env.example)

## Tests

Use Node.js 24, the dependencies installed above, and a running **local** MongoDB. The tests start their own server and use disposable databases and directories. The browser suite also requires Chrome, or a Chromium executable specified by `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

From a new PowerShell window at the repository root:

```powershell
Set-Location server
npm.cmd test
npm.cmd run test:browser
```

The integration tests cover owner-only file access, upload recovery, handoff permissions, and revision receipts. The browser tests exercise interrupted downloads, replacement requests, and the receipt in both views. To use a different local MongoDB port, set `TEST_MONGODB_URI` before running the suites. [Test sources](server/tests)

## Deployment

For Render and MongoDB Atlas, deploy the Git revision you intend to demonstrate. Use **one Render web service with one Node process** because upload quotas and demo admission are coordinated within that process.

| Render setting | Value for this repository |
| --- | --- |
| Root directory and runtime | `server`, Node.js 24 |
| Build and start commands | `npm ci --omit=dev` and `npm start` |
| Health check path | `/ready` |
| Persistent disk mount | `/var/data`, on a filesystem that supports hard links |

1. **Connect Atlas.** Create a database user with `readWrite` on the application database. Allow the service’s outbound addresses in Atlas and store the connection string, including the database name, in Render’s secret `MONGODB_URI` environment variable.
2. **Configure disk and networking.** Set `NODE_ENV=production`, `STORAGE_PATH=/var/data/files`, and `TEMP_PATH=/var/data/temp`. Use separate, private, writable directories and leave space for uploads in progress. Bind to `0.0.0.0` and use the platform-supplied `PORT`. Set `TRUST_PROXY_HOPS` to the actual number of trusted proxy hops. Use the reachable HTTPS dashboard address when generating links for other devices so recipients can verify downloads.
3. **Choose account access.** Set `ALLOW_REGISTRATION=false` for a sample-only public entry point. Existing accounts can still sign in. To enable sign-ups, set it to `true`, redeploy, and check `registrationOpen` at `/api`.
4. **Verify before sharing the URL.** Check that `/ready` returns 200, then follow the signed-out demo through to the receipt. With a test account, upload a small file, restart the service, download it, and compare its checksum to the original. Publish the HTTPS `/demo` link once that deployment is verified.

### Operational reference

| Area | Behavior |
| --- | --- |
| Uploads | The dashboard queues one file per request. `MAX_FILE_SIZE` defaults to 100 MiB. `MAX_ACCOUNT_STORAGE_BYTES` defaults to 500 MiB per account in production and unlimited in development. |
| Temporary storage | Each staging slot reserves `MAX_FILE_SIZE + 1` bytes. `MAX_STAGED_UPLOAD_BYTES` defaults to the larger of 512 MiB and one slot. At most 32 slots are active. A full staging area returns 503 with a retry interval. |
| Handoffs | Choose 1 hour, 24 hours, or 7 days. Each new handoff supports up to 200 MiB, one open replacement request at a time, and up to 20 revisions. The server builds up to two new handoffs at once. |
| Samples | The server allows up to 15 starts per minute per client IP and holds up to 250 demo records. Sample file bytes ship with the app. |
| Diagnostics | `/health` checks the HTTP process. `/ready` checks MongoDB and returns 503 if unavailable. `/api` lists routes. The dashboard sends `X-Requested-With: FileServer` on requests that change state. |

