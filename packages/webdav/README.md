# Zotero WebDAV on Cloudflare R2 (optional)

A small WebDAV server that runs on your Cloudflare account and stores Zotero's attachment files in an R2 bucket. Zotero desktop and Zotero for iOS/Android can sync files to it instead of Zotero Storage. The MCP server in this repository can then read PDFs straight from the same bucket.

Forked from [abersheeran/r2-webdav](https://github.com/abersheeran/r2-webdav) (Apache-2.0), with security fixes. See [NOTICE](NOTICE).

## What it changes compared to upstream

- **Fails closed.** If `USERNAME` or `PASSWORD` is not set (or the password is shorter than 16 characters), every request is refused. Upstream accepted `undefined:undefined` as credentials in that case.
- **Only `/zotero/` can be changed.** Writes and deletes anywhere else are refused. In particular `DELETE /`, which in upstream deletes every file in the bucket, is refused, and so is deleting the `/zotero/` folder itself.
- **Safer paths.** Encoded slashes, `..` and similar tricks are rejected. COPY/MOVE can only target `/zotero/` on the same server.
- **No infinite-depth listings.** `PROPFIND` with `Depth: infinity` is refused. Zotero only uses `Depth: 1`.
- Dependencies updated (`@xmldom/xmldom` 0.8.15, no known advisories at the time of writing).

## Costs and limits

- R2: the first 10 GB of storage per month are free, then about US$0.015 per GB-month. Cloudflare's [R2 pricing page](https://developers.cloudflare.com/r2/pricing/) has current numbers.
- Workers Free plan works for normal file sync (each request is small). **Large folder listings need more CPU.** In a local test, listing a `/zotero/` folder with 10,000 files (about 5,000 attachments) took roughly 100–150 ms of CPU to build the response. That is over the Free plan's 10 ms limit and fine on the Workers Paid plan. Zotero runs such a listing when you click *Verify Server* and during its periodic clean-up of orphaned files, so on the Free plan those steps may fail for large libraries while ordinary syncing keeps working.

## Set up (Windows PowerShell)

You need a Cloudflare account and Node.js (see the main [README](../../README.md#before-you-start)). Run these from the repository folder.

1. **Sign in to Cloudflare** (opens a browser):

   ```powershell
   npx wrangler login
   ```

2. **Create the bucket:**

   ```powershell
   cd packages\webdav
   npx wrangler r2 bucket create zotero-webdav
   ```

   If you choose a different name, change `bucket_name` in `wrangler.jsonc` to match.

3. **Make a long random password.** For example, in PowerShell:

   ```powershell
   -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
   ```

   Save it in your password manager. You will type it into Zotero once.

4. **Set the secrets before the first deploy.** Each command asks you to paste the value:

   ```powershell
   npx wrangler secret put USERNAME
   npx wrangler secret put PASSWORD
   ```

   If Wrangler says the Worker doesn't exist yet and offers to create it, answer yes.

5. **Deploy:**

   ```powershell
   npx wrangler deploy
   ```

   Wrangler prints the address, e.g. `https://zotero-webdav.<your-subdomain>.workers.dev`.

6. **Point Zotero at it.** In Zotero desktop: *Settings → Sync → File Syncing*. Under *Sync attachment files in My Library using*, choose **WebDAV**. Enter the address from step 5 as the URL (Zotero adds `/zotero/` itself), plus your username and password. Click **Verify Server**; if Zotero offers to create the `zotero` folder, accept. On iOS: *Settings → Sync → File Syncing → WebDAV*, same values.

7. **Let the MCP server read PDFs from the bucket.** In `packages/mcp-server/wrangler.jsonc`, uncomment the `r2_buckets` line so it reads:

   ```jsonc
   "r2_buckets": [{ "binding": "ZOTERO_FILES", "bucket_name": "zotero-webdav" }],
   ```

   and deploy the MCP server again.

## Back up your bucket

R2 has no undo or recycle bin. A wrong delete in Zotero, or anyone holding your password, can remove files for good. Keep a periodic copy:

- Zotero desktop keeps local copies of files it has downloaded, which is a partial backup.
- For a full copy, use any S3-compatible sync tool (for example `rclone sync`) with an [R2 API token](https://developers.cloudflare.com/r2/api/tokens/) to copy the bucket to your computer or another storage provider, say once a month.

## Security notes

- Anyone with the username and password can read and change your Zotero files. Use a long random password and keep it only in Zotero and your password manager.
- To change the password: `npx wrangler secret put PASSWORD`, then update it in every Zotero app.
- The server never needs to be reachable from anything except your Zotero apps.

## Development

```powershell
npm test          # unit tests for the security rules
npx wrangler dev  # local server with a local bucket; set USERNAME/PASSWORD in .dev.vars
```
