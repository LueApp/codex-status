# Cloudflare dashboard settings

The intended public address is **https://codex-status.lue-app.com**. For **Remote control → sign in → select your PC**, follow [the account relay setup](remote-control.md): create one GitHub OAuth App and a Cloudflare D1 account database, set the runtime OAuth secrets, and use `npm run deploy:cloudflare` in Cloudflare Builds. The build variable `CODEX_STATUS_D1_DATABASE_ID` selects your database; the script applies migrations and deploys the Worker. Each user approves their account on their own PC. Task databases and Codex remain on the PC.

The static-only and direct Tunnel/Access alternatives below remain available. No Cloudflare account action, tunnel deployment or Nextcloud change is performed by the build.

## Static-only alternative: Worker with static assets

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

The `lue-PC` service listens on **127.0.0.1:4310** in local password mode. When deployed using the static-only configuration, `codex-status.lue-app.com` does not relay traffic. Use the [remote relay configuration](remote-control.md) for account-based phone access, or one of these direct connection methods.

### Immediate access from another computer: SSH

If the other computer can already reach this PC over SSH (directly or through your VPN), run there:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 14310:127.0.0.1:4310 lue@YOUR_PC_SSH_ADDRESS
```

Keep SSH open and visit **http://127.0.0.1:14310** on that computer. Sign in with the existing `VIEWER_PASSWORD` from `~/.config/codex-status/service.env` on `lue-PC`. No app configuration change is needed. `YOUR_PC_SSH_ADDRESS` must actually be reachable; the PC's local hostname is not automatically reachable over the Internet. The collector continues using local loopback delivery. Keep the PC awake and its services running.

### Phone/browser access: Cloudflare Tunnel + Access

Use **codex-pc.lue-app.com** as the private machine hostname. Configure the following in your Cloudflare dashboard; none of these steps is executed by this repository.

1. Create a named tunnel under **Networking → Tunnels**. Follow the dashboard's connector installation instructions on **lue-PC**, and wait for a healthy connector. The connector must run on the PC to reach its loopback service. A tunnel on a separate Nextcloud server cannot reach this PC's `127.0.0.1` without an additional private connection. [Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/)
2. Before adding the published route, create the Access applications below under **Zero Trust → Access controls → Applications**. Copy each application's **Application Audience (AUD)**. Create a service token for the collector and store its ID/secret privately. [Access applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

| Access application | Domain/path | Policy |
| --- | --- | --- |
| Codex PC viewer | `codex-pc.lue-app.com` | Allow only your login email, using your configured identity provider or one-time PIN |
| Codex PC collector | `codex-pc.lue-app.com/api/ingest/*` | **Service Auth**, including only the collector's service token |

The more specific ingestion application has its own policy and audience; it does not inherit the viewer policy. [Application path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)

3. In the tunnel's **Routes → Add route → Published application**, use:

```text
Hostname:     codex-pc.lue-app.com
Service URL:  http://127.0.0.1:4310
```

Leave the origin Host header unchanged. Use a named tunnel: Cloudflare Quick Tunnels do not support the SSE updates this app uses. [Published routes and Quick Tunnel limits](https://developers.cloudflare.com/tunnel/get-started/)

4. On `lue-PC`, merge these settings into **~/.config/codex-status/service.env**, replacing every placeholder and preserving the existing generated secrets/database settings:

```dotenv
HOST='127.0.0.1'
PORT='4310'
AUTH_MODE='cloudflare'
ALLOWED_HOSTS='["codex-pc.lue-app.com"]'
ALLOWED_ORIGINS='["https://codex-status.lue-app.com","https://codex-pc.lue-app.com"]'
CF_ACCESS_ISSUER='https://YOUR_TEAM_SLUG.cloudflareaccess.com'
CF_VIEWER_AUD='VIEWER_APPLICATION_AUD'
CF_INGEST_AUD='COLLECTOR_APPLICATION_AUD'
OPERATOR_EMAILS='["YOUR_LOGIN_EMAIL"]'
EXECUTION_ENABLED='1'
```

Add these to **~/.config/codex-status/collector.env**, preserving `COLLECTOR_ID`, `COLLECTOR_TOKEN`, `SPOOL_PATH` and other existing values:

```dotenv
DASHBOARD_URL='https://codex-pc.lue-app.com'
CF_ACCESS_CLIENT_ID='COLLECTOR_SERVICE_TOKEN_CLIENT_ID'
CF_ACCESS_CLIENT_SECRET='COLLECTOR_SERVICE_TOKEN_SECRET'
```

The tunnel connector token, Access service token, and app `COLLECTOR_TOKEN` are different credentials. Keep them out of browser fields, URLs and Git. In Cloudflare auth mode, the collector must use the HTTPS route: its local loopback requests would lack the Access JWT required by the backend.

5. When active Codex runs have finished, apply both files together:

```bash
systemctl --user restart codex-status.service codex-status-collector.service
```

6. On the remote computer or phone, open **https://codex-pc.lue-app.com directly** and sign in through Access. The same dashboard is served there. Your email must match `OPERATOR_EMAILS` to create/resume tasks. This configuration uses Access SSO, so the app's password login is not used. The loopback password URL from the SSH option will no longer authenticate in this mode; use the protected hostname.

The public page's **Connect a machine** password form is for password-authenticated endpoints. Its cross-origin requests intentionally omit cookies, so it cannot carry an Access login cookie to another hostname. For this Access setup, open the private hostname directly; do not enter service-token secrets in the public page. Verify live updates, collector heartbeat, and a small test task after your actual tunnel is configured. This production Cloudflare route has not been provisioned or verified here.

### Other existing private routes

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

The primary public-site workflow uses the service’s own password/pairing authentication over a private/encrypted connection. For Access, use the explicit SSO configuration above and open the protected machine page directly. The public site's cross-origin password connection does not forward Access cookies. Do not assume that opening a separate Access login tab makes that password workflow compatible.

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
