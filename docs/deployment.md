# Cloudflare dashboard settings

The intended public address is **https://codex-status.lue-app.com**. The public deployment serves only the introduction, browser UI, setup guide and checksummed downloads. Each connected machine runs its own authenticated Node service and collector. No Cloudflare account action, tunnel deployment or Nextcloud change is performed by the build.

## Recommended: Worker with static assets

In **Cloudflare dashboard → Workers & Pages**, create a Worker connected to **LueApp/codex-status**. Give the Cloudflare GitHub integration access to that private repository.

| Setting | Value |
| --- | --- |
| Worker / project name | `codex-status` |
| Repository | `LueApp/codex-status` |
| Production branch | `main` |
| Root directory | Repository root (blank or `/`) |
| Build command | `npm run site:build` |
| Deploy command | `npx wrangler deploy` |
| Node version | `24.15.0` (`.node-version`; set `NODE_VERSION` if needed) |
| Assets directory | `site-dist` (configured in `wrangler.jsonc`) |

Cloudflare installs npm dependencies and builds the static output. Do not use `npm start` for a Cloudflare build: it starts the private Node service, which belongs on a Codex machine. No OpenAI key, dashboard password, collector token or database belongs in the Cloudflare build environment. [Cloudflare Git builds](https://developers.cloudflare.com/workers/ci-cd/builds/) · [Static assets](https://developers.cloudflare.com/workers/static-assets/)

After the first successful build, open the Worker’s **Settings → Domains & Routes → Add → Custom Domain**, and enter **codex-status.lue-app.com** in the `lue-app.com` zone. Let Cloudflare create the corresponding DNS record. The introductory site should be public; the private service authenticates access to task data and execution.

## Alternative: Cloudflare Pages

Create a Pages project from the same repository:

| Setting | Value |
| --- | --- |
| Framework preset | None |
| Production branch | `main` |
| Build command | `npm run site:build` |
| Build output directory | `site-dist` |
| Root directory | Repository root |
| Environment variable | `NODE_VERSION=24.15.0` |

Pages needs no separate deploy command. Add `codex-status.lue-app.com` in **Custom domains** after the build. Use either the Worker or Pages mapping, not both for the same hostname. [Pages build configuration](https://developers.cloudflare.com/pages/configuration/build-configuration/)

## What the deployed website does

- web2local is checked at loopback port 7878 (configurable).
- Install/start actions use its `/handshake` and `/deploy` protocol and retain native approval. A small deployment script downloads a SHA-256-pinned runtime archive; it stays below web2local’s 1 MiB script limit.
- A random pairing secret stays in page memory. Only its hash and the exact site origin reach the approved script and private one-use pairing file.
- Successful installation requires an authenticated service connection; installer exit alone is not success.
- Without web2local, users can download the configured installer and read `/guide.html`, including manual setup and remote connection instructions.
- Once connected, browser API/SSE traffic goes directly to the selected machine. Dashboard tokens are held in memory; saved connections contain only addresses and labels.

The installer supports Linux user services, Node 24.15+ (24.x), an existing Codex CLI/login, curl and systemd. It does not install a Cloudflare tunnel or expose a public machine port. The compiled Node runtime and production dependencies are bundled, so npm is not needed on the target machine. macOS/Windows manual installation is documented but unverified.

## Remote machine connection

A running loopback service is not automatically reachable from another computer. Choose one of:

1. A private HTTPS route/VPN/reverse proxy that can reach the machine’s service.
2. An SSH tunnel, for example `ssh -N -L 14310:127.0.0.1:4310 USER@MACHINE`, then connect to `http://127.0.0.1:14310`.
3. A Cloudflare Tunnel that you configure to reach the service on that machine. Keep this separate from the public static website.

The public site’s exact origin must appear in the service’s `ALLOWED_ORIGINS`. Installation/start pairing configures it automatically. For a private HTTPS endpoint, add its hostname to `ALLOWED_HOSTS`, for example:

```dotenv
ALLOWED_ORIGINS='["https://codex-status.lue-app.com"]'
ALLOWED_HOSTS='["codex-machine.lue-app.com"]'
```

If using an existing Cloudflare Tunnel, a possible route is:

```text
Public service hostname: codex-machine.lue-app.com
Origin service:          http://127.0.0.1:4310
```

That origin refers to the **connector’s machine**. If the connector runs elsewhere, configure a private path it can actually reach. The app password/pairing remains required. Do not put credentials in DNS, routes, query strings or frontend environment variables. Browser local-network permissions can affect public HTTPS → loopback access; opening the forwarded service address directly is a supported fallback.

## Optional Cloudflare Access

The primary public-site workflow uses the service’s own password/pairing authentication over a private/encrypted connection. You can additionally protect a private service hostname with Access. Cross-origin Access login depends on browser cookie and Access CORS settings; the reliable fallback is to open that private service’s own page and sign in there.

The retained backend `AUTH_MODE=cloudflare` verifies Access JWT signatures/issuer/audiences. For central monitoring, configure a viewer application and a more-specific `/api/ingest/*` Service Auth application with distinct audiences. Collectors send the two Cloudflare service-token headers plus their own application ingestion token. Viewer identities can execute only if `EXECUTION_ENABLED=1` and their email is explicitly present in `OPERATOR_EMAILS`. Never use a bypass Access policy for a private data API. [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) · [JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

## Optional central server / Nextcloud

Dockerfile, `compose.yaml`, `compose.local.yaml`, a persistent database volume and health check remain available for an independent central monitoring service. They do not mount Nextcloud directories. The tunnel profile is opt-in and contains placeholders; it was not started. The default Compose service publishes no host port. A local-only container preview uses:

```bash
docker compose -f compose.yaml -f compose.local.yaml up --build -d dashboard
```

That preview binds `127.0.0.1:4311`. The public website and Linux installer do not require Docker. If the backend is hosted separately from Codex machines, collectors initiate outbound authenticated ingestion. Remote execution is only for the machine hosting the connected service; connect directly to another machine’s service to run Codex there.

After publishing the public website, you can add an **External sites** entry in Nextcloud named **Codex tasks** pointing to `https://codex-status.lue-app.com`. Open it as an external link. The app blocks framing, and authentication/browser restrictions can also prevent embedding. No existing Nextcloud configuration was modified. [Nextcloud External sites](https://docs.nextcloud.com/server/latest/admin_manual/configuration_server/external_sites.html)

## Operations

Installed Linux services are `codex-status` and `codex-status-collector`. Runtime, configuration and databases are kept in separate private user directories listed in the README. Reinstalling preserves credentials and state. The start/connect button does not restart an already-running service. A manual user-service restart can terminate its active child runs; finish work first and inspect unknown executions after an unexpected restart.

For backups, stop only this service when idle and copy its SQLite database and any WAL/SHM files coherently; also preserve a collector spool if undelivered work matters. Restore matching backend/collector state. Do not delete a backend’s task creation records while replaying later queued events from its collectors. Do not use Compose `down -v` unless deliberately deleting the app’s volume.

## Checks after your Cloudflare deployment

Confirm the intro and downloads load from the custom domain; try both installer guidance and an approved web2local install/start; verify a paired/password connection, cross-origin live updates, and a real new/resumed Codex task; confirm unauthorized origins/users cannot access data or execution. Verify remote routing on the actual machines and mobile browser. Cloudflare publishing, native web2local deployment, and your production tunnel/Access topology are intentionally left for your dashboard setup.
