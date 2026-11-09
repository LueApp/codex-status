# Private localhost previews

Service **0.13.0+** can open a web app running on a paired PC from another PC or phone. The app can keep listening on loopback; it does not need a public listening socket or its own tunnel installation.

## Use a preview

1. Update the PC's Codex Status service to **0.13.0 or later** after its active Codex runs finish. Keep it paired, awake, and online.
2. In a remotely connected dashboard or All PCs, click **Open preview** beside a localhost link in a response. Markdown links, bare `localhost:port`/`127.0.0.1:port` links, and URLs in inline code are supported. Allow the website to open the preview tab.
3. Use the app normally: navigate pages, submit forms, call its APIs, and use live WebSocket or server-sent-event updates. The link's path, query, and fragment are retained. The preview has its own browser session, so the app may ask you to sign in.
4. **Stop preview** closes access. A preview also expires after 30 minutes or when its originating account session expires or signs out. Disconnecting the PC from the account revokes its previews. Idle live connections observe revocation after their current bounded poll, normally within 15 seconds.

Each preview has its own hostname, bound to one PC and one localhost origin/port. Dashboard account cookies and internal relay headers are never forwarded to the app. Opening a preview does not start, stop, or restart a Codex task. Closing only the preview tab leaves its temporary access grant until expiry; use Stop preview to revoke it immediately.

## Website owner: one-time hosting setup

The existing dashboard hostname is insufficient for isolated web apps. Configure a separate wildcard namespace; the example below uses `*.preview.lue-app.com`. Ordinary users keep using their existing GitHub account and need none of this setup.

1. Add a **proxied wildcard DNS record** for `*.preview.lue-app.com` in your Cloudflare zone. A Worker-only route can use an AAAA record with name `*.preview` and the discard-prefix address `100::` as its placeholder origin; the Worker handles preview requests itself.
2. Make sure the edge TLS certificate covers **`*.preview.lue-app.com`**. A certificate for `*.lue-app.com` covers only one hostname level and does not cover these deeper names. Use a namespace for which you have suitable certificate coverage. [Cloudflare certificate coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)
3. Under the existing **codex-status Worker → Settings → Domains & Routes**, add the **route** `*.preview.lue-app.com/*` in the correct zone. Wildcard routing uses a Worker Route; ordinary Worker Custom Domains require an exact hostname. [Worker routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)
4. Add the non-secret **runtime variable** `PREVIEW_DOMAIN=preview.lue-app.com` to that Worker, then save/deploy it. Use the hostname only: no scheme, wildcard, port, or path. It must not be the dashboard hostname or a parent of it. The existing `keep_vars` setting preserves manually configured runtime variables on later deployments.
5. Deploy the release normally. The deploy script applies `0002_previews.sql` alongside the existing account migrations. Preview requests must reach the Worker before static assets; the checked-in configuration enables that routing.
6. Check the dashboard's `/remote/status`: `previews: true` confirms that a preview domain is configured. It does **not** prove DNS, TLS, or the wildcard Worker route works. Test an actual localhost link from a second PC after updating the source PC's service.

Without this hosting setup, Open preview explains that the website owner must configure previews. Existing task monitoring and controls continue to work. No wildcard DNS, certificate purchase, or Cloudflare account changes are performed by local tests or by the PC installer.

## Compatibility and limits

- HTTP and HTTPS localhost addresses are accepted: `localhost`, `127.0.0.1`, and `[::1]`. Local HTTPS must have a certificate trusted by the PC service. LAN addresses, arbitrary Internet hosts, URL credentials, the dashboard's service port, and the default installation-bridge port are rejected.
- Root-relative and relative application URLs work naturally. Same-port localhost redirects are translated to the preview hostname. Apps with hardcoded localhost URLs in HTML/JavaScript, multiple local API ports, or strict public-host settings may require an external/base-URL configuration. Redirects to a different localhost port require a separate preview.
- Request bodies are limited to **2 MiB**, HTTP responses to **32 MiB**, and individual WebSocket messages to **256 KiB**. Up to four live connections per preview and eight per PC are supported. There are at most 16 active previews per account. Service workers are disabled for temporary preview origins.
- HTTP and WebSocket streams use bounded reads over the existing relay. Their traffic and polling count against the existing account/global request and transfer quotas. Platform limits also apply. Requests are never queued for execution when an offline PC returns, and an uncertain form submission is not automatically retried.
- The cloud stores temporary target URLs, ownership, expiry, and hashed access credentials. Expired records are removed when another preview is created or during account maintenance. App response bodies are streamed rather than saved in the account database. The website operator and Cloudflare can read forwarded traffic; this is not end-to-end encryption.

## Verification

`npm run test:previews` exercises a real local Worker, account database, relay, PC service, and web app in Chromium. The browser is prevented from directly reaching the PC/app ports. The fixture verifies nested paths, query/fragment preservation, CSS/JS, forms, cookies, redirects, fetch, binary bytes, SSE, WebSockets, isolation, and explicit close. Unit/access tests cover loopback validation, credential stripping, grant separation, one-use bootstrap, cross-origin rejection, expiry, and sign-out. GitHub identity is a fixture; no real account or Codex task is needed.
