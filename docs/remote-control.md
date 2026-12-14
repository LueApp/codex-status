# Remote control with your account

Codex Status 0.6 lets each user pair their own PCs with a GitHub account. After pairing once, open **https://codex-status.lue-app.com → Remote control**, sign in, and select a PC. The phone can use mobile data or another network. It needs no web2local installation, Cloudflare account, enrollment key, or direct route to the PC.

The website owner configures the hosted service once. Each PC still needs Codex installed and signed in, Node 24.15+ (24.x), and the local Codex Status service. The current installer supports Linux. Each installation exposes the sessions/files available to its operating-system user; use separate OS users/service instances for separate people on a shared computer.

## User setup

1. **On the PC**, open the website and choose **Remote control → Sign in with GitHub**.
2. Choose **Connect this PC**. Use web2local to install/start the service and approve its native dialogs. Without web2local, use the downloadable installer and its instructions. An already installed service can also be connected using its local dashboard password.
3. The dashboard opens **Machines → Remote access**. Press **Connect this PC to my account**. If you reached the dashboard through another entry point, open Machines manually.
4. On the public website, your signed-in account claims the pairing request automatically. **On the PC**, check the displayed GitHub account name/ID and press **Approve @your-name**. Merely possessing the temporary code does not enable control.
5. Wait for **Connected to the relay**. Later, sign in with the same account on the phone and open the PC from the machine list.

If you are using the local page at `http://127.0.0.1:4310`, it displays a temporary pairing code. Open the public website in another tab/device, sign in, choose **Pair using a code from your PC**, and enter the code. Return to the PC to approve the displayed account. A code expires after ten minutes and can be claimed only once. Cancel and restart if it was claimed by the wrong account or expired.

An existing Linux installation can be started with:

```bash
systemctl --user start codex-status.service codex-status-collector.service
```

Keep the PC awake and online. Closing the website does not stop the service or Codex tasks. OS sleep/user-session policies can stop connectivity; the tool does not wake a sleeping PC or change power settings.

If the website repeatedly shows the PC as **Offline**, open **Machines → Remote access** on the PC to see the last disconnect and reconnection time. With service 0.20.1 or later, use the local journal to see earlier incidents:

```bash
journalctl --user -u codex-status.service --since today -o short-iso --grep='Remote relay'
```

Each disconnect records which stage failed, the WebSocket close code, the age of the last heartbeat reply, and the scheduled retry delay in milliseconds. A `null` heartbeat age means the connection never received a reply. A transport error code or HTTP status appears when available. A subsequent `Remote relay connected` entry confirms recovery. Compare these timestamps with the PC's network or suspend journal to investigate a particular outage.

Choose **Rename [PC]** in the account's remote machine list to give a paired PC a recognizable name, such as **Office PC** or **Home laptop**. Enter a name of up to 100 characters and choose **Save name**. The name is shared across browsers signed in to that account and can be changed while the PC is offline. It changes the account display name; the operating-system hostname and recorded task history stay intact.

Choose **All PCs overview** on the account page or in a remotely connected dashboard to work with all paired PCs together. Each card shows its account PC name. **View details**, **Follow up**, **Send live input**, **Stop**, and **Done/Reopen** use the same controls as a single-PC dashboard and stay in the combined view. Choose **+ New task**, then **New task on [PC]** to start work on that PC. Open **Machines** to check each PC’s connection. The **Sessions** tab lists saved conversations grouped by PC, with history and reply controls in the same page. Model settings, folders, response images, and attachment transfers always use the PC that owns the selected session; switching cards cannot redirect an in-progress request or upload. Search, PC/location filters, reading preferences, and desktop notifications remain available.

The combined view refreshes each PC independently. Selecting a PC limits snapshot requests to that PC. Hidden tabs pause unless desktop notifications are enabled. **Online · Updates delayed** means the relay sees the PC but its latest dashboard read failed. **Offline** means the relay has lost contact. In both cases, the dashboard marks the last received cards as stale and disables their controls until a fresh read succeeds. Open reply drafts are retained while it reconnects. Refreshing the browser clears temporary history and drafts. Removed PCs and expired account sessions clear their cards and close their dialogs. A quota response displays its retry time. Machine limits affect that PC, and shared relay limits apply to remote requests across the workspace.

## What remote users can do

With service **0.13.3+**, an authenticated local connection is matched to its account PC using the paired device ID, account owner, and relay address. Matching never relies on equal PC names. The Workspace selector uses the account name, such as **Office PC · Local**, and merges the duplicate direct/account entries. Task details and saved conversations also show the PC name and **Local connection** or **Remote connection**.

All PCs prefers a verified, previously connected loopback service for that PC's tasks, sessions, conversation history, and actions. Other PCs continue through the account relay. A local PC can still be used if its relay connection is offline. If the local connection becomes unavailable, later requests can use that same PC's relay; a submitted write is never automatically replayed on a different transport. Each matched local request includes the expected paired PC ID, which the service checks before handling it. An older service or an unverified connection stays separate until it can be identified. Update the local service after active runs finish, then connect locally once on the public website.

Open **View details → Conversation history** (or **Read previous conversation** in the timeline) to read the saved discussion, including messages from before Codex Status started monitoring that session. The timeline shows monitored activity; the history tab reads the original session from its PC. **Load older activity** retrieves earlier pages and **Refresh history** fetches the latest saved messages. The same reader is available under **Sessions → View session**, including in All PCs. Reading history never starts or resumes a Codex run.

History stays tied to its original PC and collector, even when session IDs match on different PCs. Failed reads show **Retry history** and keep already loaded pages. The source PC and collector must be online; deleted or ephemeral sessions have no stored conversation to retrieve. Service **0.13.2+** also permits reading a known monitored thread before its next session catalog sync. Update after active runs finish.

Use **Workspace** at the top of either dashboard to switch directly between a saved local/direct connection, **All PCs**, and a paired PC. A paired PC uses the same account workspace as All PCs, narrowed to that PC. **Manage connections** opens setup and naming tools; **Back to dashboard** returns to the previous workspace. Browser Back/Forward also follows workspace changes.

Switching local/account views preserves their search, filters, open details, and drafts in the current tab. Overview/Sessions navigation and account PC filtering preserve unsent live-input text too. Hidden views pause their subscriptions. Refreshing the browser restores the selected workspace but clears temporary drafts. Failed connection or installer attempts leave the previous target selected, and pending requests remain bound to the PC where they began.

On a dashboard served directly by the local service, account sign-in is hosted separately: choosing All PCs opens the public website in another tab and keeps the local tab intact. Public-site users can switch local/account views in one tab. Update the service to **0.13.1+** to get the new switcher on a locally served dashboard; the public website receives it automatically.

Service **0.13.0+** also supports private interactive previews of localhost web apps from response links. The website owner first configures a separate wildcard preview hostname. See [private localhost previews](remote-previews.md) for setup, supported interactions, and limits.

After account ownership is checked, the same local dashboard handles task progress, saved sessions/history, new tasks, replies, stopping service-controlled runs, directories, model/reasoning selection, and the optional approval/sandbox bypass checkbox. Codex execution and authentication stay on that PC. Sessions belong to the connected installation; this release has one account owner per PC, with no sharing or remote ownership transfer.

A selected remote PC normally refreshes every ten seconds during a run and every fifteen seconds when idle. All PCs spaces remote refreshes according to the number of online machines. Service 0.14.1 and later can return fresh collector heartbeats without repeating an unchanged task list. Older services continue to return full snapshots. “Collector offline” means a current observation showed an overdue heartbeat. “Waiting for a fresh update” marks a stale observation. Direct/local dashboards continue to use SSE. Remote polling allows the relay to finish each request promptly rather than hold a permanent HTTP response open. Other views may make their own bounded requests when opened.

The account session lasts up to 30 days and renews during account checks or successful remote dashboard requests, at most once per day. A valid older session is upgraded automatically on its next request; a session that already expired requires signing in again. Sign out explicitly to end the session. Only an opaque HttpOnly cookie authenticates the browser. A non-secret selected-machine ID is stored per tab so refresh works, and different tabs can select different PCs. Each API call checks the signed-in account against the selected machine. Switching accounts cannot give an old tab access to another person's machine.

**Disconnect [PC]** on the account page or **Disable remote access** on the PC revokes access. Existing Codex tasks continue. Disabling locally disconnects immediately even when the relay cannot be reached; remove the old account record later if cleanup failed. Reconnecting a revoked PC requires a fresh local pairing approval.

Commands fail while a PC is offline; they are never queued for execution when it returns. If submission loses its acknowledgment, inspect the task before intentionally submitting a new request. Normal retries preserve execution UUIDs, and the backend deduplicates them across restarts. A stopped connection does not change task outcome.

## One-time setup by the website owner

This repository prepares and tests the deployment files. Configure deployment in the Cloudflare dashboard; no deployment or account creation is performed by local tests.

### 1. Register GitHub sign-in

Create an OAuth App at **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**:

| Field                      | Value                                                   |
| -------------------------- | ------------------------------------------------------- |
| Application name           | Codex Status                                            |
| Homepage URL               | `https://codex-status.lue-app.com`                      |
| Authorization callback URL | `https://codex-status.lue-app.com/auth/github/callback` |

Save its **Client ID** and generate a **Client secret**. This application requests public identity only, with no private-repository scope. Tokens are used once on the Worker to read the authenticated GitHub ID, then discarded. Account ownership uses the stable numeric GitHub ID, not a user-supplied email/name. Login uses state and PKCE; the callback is consumed once. [GitHub OAuth setup and flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)

### 2. Create the account database

In **Cloudflare → Storage & Databases → D1**, create a database named `codex-status-accounts` and copy its **Database ID**. This ID is configuration, not a password. The database stores accounts, pairing requests, machine ownership and quotas. It does not store task histories or submitted prompts.

### 3. Configure the Worker build

In **Workers & Pages → codex-status → Settings → Build**:

| Setting           | Value                                                       |
| ----------------- | ----------------------------------------------------------- |
| Git repository    | `LueApp/codex-status`                                       |
| Production branch | `main`                                                      |
| Build command     | `npm run site:build`                                        |
| Deploy command    | `npm run deploy:cloudflare`                                 |
| Node version      | `24.15.0` (`NODE_VERSION` if needed)                        |
| Build variable    | `CODEX_STATUS_D1_DATABASE_ID` = the Database ID from step 2 |
| Custom domain     | `codex-status.lue-app.com`                                  |

The deploy script validates the ID, generates a temporary Wrangler configuration, applies the checked-in D1 migrations, and deploys the Worker/assets/Durable Object configuration. It stops on migration failure. No database ID needs to be committed to GitHub. The Cloudflare build token must allow this D1 migration and Worker deployment. The static-only `wrangler.jsonc` remains available but cannot provide account control. Pages-only hosting does not run this relay. [Cloudflare Git build configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

### 4. Add runtime secrets and deploy

For Git deployments, set both values as encrypted **Build secrets** for the production build:

- `GITHUB_CLIENT_ID`: the Client ID from step 1.
- `GITHUB_CLIENT_SECRET`: the Client secret from step 1.

The deploy command passes only this pair to Wrangler as encrypted Worker runtime secrets using a temporary private file. The site build does not bundle them. Alternatively, configure both directly under the Worker’s **Settings → Variables and Secrets** and leave both build secrets unset. That option inherits bindings from the most recently uploaded Worker version, which can be a branch preview. The checked-in configuration sets `APP_ORIGIN=https://codex-status.lue-app.com`; the hostname and GitHub callback must match it exactly. If you use a different hostname, change that configuration and the GitHub registration together. [Cloudflare runtime secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

The remote Wrangler configuration preserves dashboard variables on later deployments and declares both GitHub secrets as required. A deployment with either secret missing now fails instead of publishing a relay with sign-in disabled. Cloudflare does not reveal a saved secret value; if it is lost, generate a new client secret in the same GitHub OAuth App and update the Worker secret before deploying. Keep the D1 database ID in the Build variable, and verify `/remote/status` after each deployment.

Keep the introduction and application routes accessible to the public; the application checks account sessions and ownership. Cloudflare Access can protect a separate administrative site, but should not put an interactive Access login in front of this Worker's machine endpoints or public OAuth flow. This design does not require an Access seat for each application user.

Check `/remote/status`: expect `configured: true` and `accountPairing: true`. That verifies the bindings/secrets are present and the D1 schema exists; the first real GitHub sign-in separately verifies the client credentials. Pair one PC, then test on mobile data. Do not enable non-production automatic deployments to this same database/hostname; staging needs separate bindings and an OAuth registration.

## Beta limits and administration

Defaults are deliberately bounded. Adjust the non-secret values in `wrangler.remote.jsonc` and deploy when raising limits:

| Limit                                            | Default                                             |
| ------------------------------------------------ | --------------------------------------------------- |
| Registered accounts / active machines total      | 100 / 300                                           |
| Active machines per account                      | 3                                                   |
| Relayed API calls per account                    | 120/minute, 10,000/day                              |
| Relayed API calls total (`DAILY_RELAY_REQUESTS`) | 50,000/day                                          |
| Account metadata requests                        | 60/minute/account                                   |
| New pairing requests                             | 5/minute/IP, 1,000/day total; at most 1,000 pending |
| Pairing claims                                   | 10/minute and 20/day/account                        |
| OAuth requests                                   | 15/minute/IP and 2,000/day total                    |
| In-flight API calls per machine                  | 8                                                   |
| Transfer per machine (`DAILY_RELAY_BYTES`)       | 2 GiB/day                                           |
| Request / response body                          | 256 KiB / 32 MiB                                    |

Daily counters reset at midnight UTC and survive restarts. Transfer quota counts relayed request bodies and response chunks, persisted before forwarding; it excludes protocol overhead. It can conservatively charge data whose delivery is interrupted. Existing users can still sign in when new-account capacity is full. These are application limits, not a hard ceiling on all Cloudflare charges or a replacement for infrastructure abuse protection.

`BLOCKED_GITHUB_IDS` accepts a comma-separated list of numeric GitHub account IDs. Deploying that configuration denies those accounts login/control and new machine connections. It does not terminate already-running local Codex tasks. Each machine has a separate Durable Object; task execution remains on its PC. Hibernatable sockets and automatic heartbeat replies keep idle connections inexpensive, but actual request/storage usage is billable under your plan. Measure the deployed beta before increasing quotas. [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

The relay runs one D1 cleanup batch every 15 minutes. Each batch can remove up to 100 expired rate counters and up to 25 eligible records from each of the previews, sessions, OAuth states, pairings and devices tables. This lets the relay retire up to 9,600 counters a day while spreading writes across the day. Live limits and grants continue to use their expiry timestamps during a backlog. Approved pairings allow one day for acknowledgment recovery. Revoked devices become eligible for deletion after 30 days. Their relay storage has a separate 30-day cleanup alarm.

D1 retains the latest 672 cleanup runs (about seven days). To inspect a spike, run this query in the account database. Each JSON field gives D1’s measured `meta.rows_written` for that table’s delete statement. A null result means the batch committed but its measurements were not saved.

```sql
SELECT datetime(scheduled_at / 1000, 'unixepoch') AS scheduled_utc, rows_written
FROM cleanup_runs ORDER BY id DESC LIMIT 96;
```

User IDs/logins remain as account records. The cloud stores hashed browser/machine credentials; a pending OAuth verifier is short-lived server-side state. Protect cloud access and backups.

## Privacy and upgrade behavior

TLS encrypts both network connections. **The website operator and Cloudflare can read relayed traffic; this is not end-to-end encryption.** The relay is trusted to route authorized requests. The local service only accepts an explicit dashboard API allowlist through this transport, and remote users cannot access its pairing-management or ingestion endpoints.

Collector redaction and output bounds still apply to uploaded task data. Submitted prompts, directory choices and execution settings pass through intact to the PC. Cloud credentials, GitHub provider tokens, local dashboard passwords and collector credentials are not bundled for the browser. Permanent access credentials are never placed in URLs; temporary OAuth code/state parameters occur in the standard GitHub redirect and are immediately replaced by a clean homepage URL. Response caching is disabled, referrers are suppressed, and Worker observability is disabled by default to avoid request-URL logging. Do not add payload/token logging.

**Version 0.5 shared enrollment keys and permanent connection codes are retired.** Upgrading the local service disables its old remote configuration and asks for account pairing. Existing task databases, Codex configuration, sessions and collector credentials are preserved. Old codes cannot claim a machine or assign ownership in the new relay. An upgrade should be done while execution is idle. Public sign-in remains unavailable until the owner finishes the new D1/OAuth setup.

## Local verification and development

```bash
npm ci
npm run site:build
npm test
npx playwright install chromium
npm run test:site
```

`test:site` also runs `test:remote` through its npm lifecycle hook. The account tests use real local Worker, D1, Durable Objects, WebSocket/HTTP transports and PC backends. GitHub and Codex are fixtures; the phone browser cannot directly access the PC. No live Cloudflare deployment or real GitHub account is needed.

A packaging-only check, with a placeholder database ID, is:

```bash
CODEX_STATUS_D1_DATABASE_ID=00000000-0000-0000-0000-000000000000 npm run deploy:cloudflare -- --dry-run
```

This skips remote migrations and upload. The generated configuration is removed afterward. For interactive local development with real GitHub login, use a separate OAuth App/callback for your loopback preview, local D1 migrations, and git-ignored `.dev.vars` secrets. Production authentication is not bypassed by a test-mode environment variable; only the test harness intercepts provider HTTP requests.
