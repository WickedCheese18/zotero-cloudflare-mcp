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

## Set up (in a web browser)

You need the Cloudflare account and GitHub copy of this repository from the main [README](../../README.md#before-you-start).

1. **Create the bucket.** In the [Cloudflare dashboard](https://dash.cloudflare.com/): **R2 Object Storage → Create bucket**, name it `zotero-webdav`. If you choose another name, change `bucket_name` in `packages/webdav/wrangler.jsonc` to match.

2. **Create the Worker from GitHub.** **Workers & Pages → Create application**, import your repository from GitHub, and use:

   | Setting | Value |
   | --- | --- |
   | Project / Worker name | `zotero-webdav` |
   | Branch | `main` |
   | Root directory | `packages/webdav` |
   | Build command | `cd ../.. && npm ci` |
   | Deploy command | `npx wrangler deploy` (the default) |

   Click **Save and Deploy**. Until you complete the next step, the server refuses every request. That is the fail-closed fix at work.

3. **Make a long random password** with your password manager's generator: 32 or more characters, letters and digits. You will type it into Zotero once.

4. **Set the login.** Your Worker → **Settings → Variables and Secrets → Add**. Add `USERNAME` (type **Secret**, any name you like) and `PASSWORD` (type **Secret**, the password from step 3), then click **Deploy**.

5. **Point Zotero at it.** In Zotero desktop: *Settings → Sync → File Syncing*. Under *Sync attachment files in My Library using*, choose **WebDAV**. Enter your Worker's address (`https://zotero-webdav.<your-subdomain>.workers.dev`) as the URL (Zotero adds `/zotero/` itself), plus your username and password. Click **Verify Server**. The server creates the `zotero` folder itself on the first successful login, so Zotero shouldn't need to; if it offers to, accept. On iOS: *Settings → Sync → File Syncing → WebDAV*, same values.

6. **Let the MCP server use the bucket.** On GitHub, open `packages/mcp-server/wrangler.jsonc`, click the pencil icon, and uncomment the `r2_buckets` line so it reads:

   ```jsonc
   "r2_buckets": [{ "binding": "ZOTERO_FILES", "bucket_name": "zotero-webdav" }],
   ```

   Click **Commit changes**; Cloudflare redeploys the MCP server automatically.

## Back up your bucket

R2 has no undo or recycle bin. A wrong delete in Zotero, or anyone holding your password, can remove files for good. Keep a periodic copy:

- Zotero desktop keeps local copies of files it has downloaded, which is a partial backup.
- For a full copy, use any S3-compatible sync tool (for example `rclone sync`) with an [R2 API token](https://developers.cloudflare.com/r2/api/tokens/) to copy the bucket to your computer or another storage provider, say once a month.

## Security notes

- **Refusals are logged permanently.** Wrong usernames or passwords, malformed logins, blocked actions (changes outside `/zotero/`, unsafe paths), missing configuration and server errors are recorded under `webdav-log/` in the separate `zotero-unverified` bucket (never the files bucket), and in Workers Logs. The routine first request of every Zotero login (sent before credentials) is not recorded. Passwords are never logged. The MCP server's `list_logged_issues` tool with `source: "webdav"` shows them.

- Anyone with the username and password can read and change your Zotero files. Use a long random password and keep it only in Zotero and your password manager.
- To change the password: edit the `PASSWORD` secret in the Worker's **Settings → Variables and Secrets**, then update it in every Zotero app.
- The server never needs to be reachable from anything except your Zotero apps.

## Development

```sh
npm test          # unit tests for the security rules
npx wrangler dev  # local server with a local bucket; set USERNAME/PASSWORD in .dev.vars
```
