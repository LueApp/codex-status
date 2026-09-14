# Remote control from your phone

After one setup on the PC, open **https://codex-status.lue-app.com → Remote control**, paste its connection code, and connect. The phone can use mobile data or any other network. The PC must be awake, online, and running Codex Status 0.5.0 or later.

```mermaid
flowchart LR
  Phone[Phone browser] -->|HTTPS + private session cookie| Relay[Cloudflare Worker + Durable Object]
  PC[Codex Status on PC] -->|Outbound authenticated WebSocket| Relay
  PC -->|Loopback only| API[Dashboard API + SQLite]
  API --> Codex[Local Codex exec]
```

## One-time Cloudflare setup by the website owner

This repository prepares the configuration; perform deployment in the **Cloudflare dashboard**. No Cloudflare credentials are needed for local development.

In **Workers & Pages → codex-status → Settings → Build**, keep the GitHub repository `LueApp/codex-status`, production branch `main`, and repository root. Set:

| Setting | Value |
| --- | --- |
| Build command | `npm run site:build` |
| Deploy command | `npx wrangler deploy --config wrangler.remote.jsonc` |
| Node version | `24.15.0` (`NODE_VERSION`, if required) |
| Custom domain | `codex-status.lue-app.com` |

The remote configuration supplies the Worker entry point, static assets, `REMOTE_RELAY` Durable Object binding, and its SQLite migration. Cloudflare applies these on deployment. Keep this configuration on subsequent deployments so the binding and migration history remain intact. The original `wrangler.jsonc` is static-only and intentionally does **not** activate a relay. A Pages-only deployment cannot run this relay. Disable non-production deployment builds unless you configure a separate staging Worker and migration lifecycle; Durable Object Workers do not get ordinary preview URLs. [Cloudflare build settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

Under **Settings → Variables and Secrets → Add**, select **Secret**, use the name **`RELAY_ENROLLMENT_KEY`**, and enter a password-manager-generated random secret of at least 32 characters. Save/deploy it as a **runtime secret**, not a build variable. Keep a private copy: you enter it once on each PC. It is unrelated to a Cloudflare API token or an OpenAI key. Missing this secret disables new enrollments. Rotating it changes enrollment access; it does not revoke existing PCs. [Cloudflare runtime secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

Deploy the latest commit in Cloudflare. Visit `https://codex-status.lue-app.com/remote/status`: before pairing, expect `configured: true`, `paired: false`, `online: false`. That endpoint contains no machine details or credentials. Keep the introductory website public. No per-PC hostname, router port, cloudflared installation, or Nextcloud change is needed.

## Enable the PC

1. On the PC, open the website and use **Start / connect existing service** with web2local, or sign in to its local dashboard at `http://127.0.0.1:4310`. Upgrade an older installation with **Install with web2local** while its tasks are idle.
2. Open **Machines → Remote access**. Leave the relay website as `https://codex-status.lue-app.com`, enter the enrollment key, and press **Enable remote access**.
3. Wait for **Connected to the relay**. Copy the connection code and save it privately before leaving. The enrollment key is cleared from the form and is not persisted on the PC.

The existing backend service maintains the outbound WebSocket and reconnects automatically. There is no additional agent service to install. The ordinary collector still uploads to the local backend with its own existing credentials. Keep `HOST=127.0.0.1` and the existing `AUTH_MODE=local` configuration; the relay does not require replacing it with Cloudflare mode. Each PC has its own code.

Installed Linux services can be started with:

```bash
systemctl --user start codex-status.service codex-status-collector.service
```

The operating system must allow these services to remain running when you leave. Sleep suspends the connection. This version cannot wake a sleeping PC or configure OS power/session settings.

## Connect on the phone

1. Open **https://codex-status.lue-app.com**.
2. Select **Remote control**, paste the PC connection code, and press **Connect remotely**.
3. Use the normal dashboard: see progress and saved sessions, start a task in a chosen PC directory, or send a reply. Model, reasoning level, and the optional approval/sandbox bypass controls work as before.

The phone needs neither web2local nor a direct connection to the PC. It gets a Secure, HttpOnly, SameSite=Strict cookie lasting up to 12 hours. Refreshing retains that connection. Codes are never put in URLs or browser storage; the cookie is unavailable to page JavaScript. Only one PC is selected per browser cookie. Sign out or switch machine and enter a different code to change PCs. Existing tabs bind requests to their selected PC and reject requests if another tab changes that cookie; reconnect explicitly before continuing.

The code grants operator access to that PC, including launching Codex with the permissions you choose. Keep it private. It remains valid until you disable access on the PC. **Disable remote access** closes remote connections and revokes the code and browser grants. Already launched Codex tasks continue. Enable again to create a fresh code. If the relay is unreachable during disabling, the PC disconnects immediately and forgets its credentials; the old relay registration can remain but can no longer reach this PC.

When the PC drops offline, an open dashboard keeps its last snapshot and shows **Reconnecting**. Requests fail while offline and are not queued for later execution. If the connection fails just after submitting a prompt, inspect the task before intentionally submitting a different request: execution may already have started. The application preserves request UUIDs for normal retries, and the backend deduplicates them across restarts.

## Optional Cloudflare Access layer

Connection codes already authenticate remote users. For an additional personal identity check, create one self-hosted Access application with both public hostname/path entries `codex-status.lue-app.com/api/*` and `codex-status.lue-app.com/remote/pair`, allowing only your identity/email. Before pairing, open **https://codex-status.lue-app.com/api/auth** on the phone and finish the Access login; return to the homepage afterward. This gives same-origin requests the Access cookie. Keep `/`, static assets, `/remote/status`, `/remote/agent`, `/remote/register`, and `/remote/revoke` outside interactive Access: machine endpoints have their own secret authentication and cannot complete a browser login. Do not put a broad site-wide Access application over them unless you also design noninteractive machine authentication. [Access application hostname/path configuration](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)

Collector credentials remain local and are never used for relay pairing. Do not change the existing collector to the public Worker URL: the relay rejects `/api/ingest/*`. The separate Tunnel/Access architecture in [deployment.md](deployment.md) is an alternative for directly hosting the backend, with separate viewer and ingestion Access audiences.

## Data and limits

HTTPS and WSS encrypt traffic on each network connection. **This is not end-to-end encryption: the relay operator and Cloudflare can read traffic in transit.** The PC remains the source of task/session data. The relay stores device names, hashed authentication secrets, and expiring browser grants; it does not persist prompts, commands, or dashboard responses. The PC stores its remote credentials in its private SQLite database, so protect database backups too.

Existing collector redaction and output limits apply before task data reaches the relay. Submitted prompts, working directories, and execution settings must reach the PC intact and are not redacted by the transport. No local dashboard password, collector token, or Codex login is uploaded to the relay. Relay logs must never be extended to dump request bodies, cookies, WebSocket frames, or authorization headers.

This first version uses one personal Durable Object hub: at most 64 registered PCs, 128 browser grants, 16 in-flight requests per PC and 128 overall. HTTP request bodies are capped at 256 KiB; responses at 32 MiB, except continuous SSE. Response chunks are 24 KiB with one outstanding credit per request, so a slow viewer applies backpressure. Socket/frame limits, heartbeat timeouts, request cancellation, and bounded reconnect delay constrain disconnected work. Idle sockets use the Durable Object WebSocket API and automatic ping replies; open SSE responses/timers can keep the object active. Cloudflare account limits and usage billing still apply. [Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

## Local verification

```bash
npm ci
npm run site:build
npm test
npx playwright install chromium
npm run test:remote
```

These commands run a local Cloudflare runtime and actual HTTP/WebSocket/SSE transports on loopback, with temporary databases and a fixture Codex executable. The mobile browser is blocked from directly accessing the PC service. Tests do not deploy to Cloudflare or run real model tasks.

For a manual local relay preview, create a git-ignored `.dev.vars` file containing a throwaway `RELAY_ENROLLMENT_KEY`, then run:

```bash
npm run site:build
npx wrangler dev --local --ip 127.0.0.1 --port 8787 --config wrangler.remote.jsonc
```

Run the ordinary local backend/collector separately as described in the README. Sign in at `http://127.0.0.1:4310`, enable remote access using `http://127.0.0.1:8787` and that throwaway key, then pair another browser at the relay URL. Before switching to the production relay, disable the local one and re-enable with the production address/key. Never commit `.dev.vars` or use a production key in screenshots or test output.
